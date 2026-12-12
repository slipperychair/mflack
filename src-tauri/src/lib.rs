use base64::{Engine as _, engine::general_purpose::STANDARD};
use lofty::{prelude::*, probe::Probe};
use rodio::{Decoder, OutputStreamBuilder, Sink, Source};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::{
    fs,
    io::BufReader,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, TryRecvError},
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use walkdir::WalkDir;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LibraryTrack {
    id: String,
    path: String,
    title: String,
    artist: String,
    album: String,
    extension: String,
    size_bytes: u64,
    modified_at: i64,
    added_at: i64,
    duration: f64,
    art: String,
    lyrics: String,
    genre: String,
    year: Option<u32>,
    track_number: Option<u32>,
    play_count: u64,
    favorite: bool,
    last_played: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanResult {
    added: usize,
    total: usize,
    removed: usize,
    tracks: Vec<LibraryTrack>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioStatus {
    playing: bool,
    position: f64,
    duration: f64,
    volume: f32,
    ended: bool,
    path: String,
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn database_path(app: &AppHandle) -> Result<PathBuf, String> {
    let mut dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    dir.push("mflac-library.sqlite3");
    Ok(dir)
}

// Schema creation/migration only needs to run once per process. Previously every
// command (including the 650 ms audio poll's neighbours) re-ran all DDL plus ten
// PRAGMA table_info scans, which is wasted disk + CPU on a low-end laptop.
static SCHEMA_READY: AtomicBool = AtomicBool::new(false);

fn open_database(app: &AppHandle) -> Result<Connection, String> {
    let connection = Connection::open(database_path(app)?).map_err(|e| e.to_string())?;
    let _ = connection.busy_timeout(Duration::from_secs(5));
    if SCHEMA_READY.load(Ordering::Acquire) {
        connection
            .execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;")
            .map_err(|e| e.to_string())?;
        return Ok(connection);
    }
    connection.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS tracks (
        path TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL DEFAULT '',
        album TEXT NOT NULL DEFAULT '', extension TEXT NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0,
        modified_at INTEGER NOT NULL DEFAULT 0, added_at INTEGER NOT NULL,
        duration REAL NOT NULL DEFAULT 0, art TEXT NOT NULL DEFAULT '',
        genre TEXT NOT NULL DEFAULT '', year INTEGER, track_number INTEGER,
        play_count INTEGER NOT NULL DEFAULT 0, favorite INTEGER NOT NULL DEFAULT 0, last_played INTEGER
      );
      CREATE TABLE IF NOT EXISTS lyrics (path TEXT PRIMARY KEY NOT NULL, content TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'local', updated_at INTEGER NOT NULL,
        FOREIGN KEY(path) REFERENCES tracks(path) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS library_roots (path TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE IF NOT EXISTS playlists (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS playlist_tracks (playlist_id INTEGER NOT NULL, track_path TEXT NOT NULL, position INTEGER NOT NULL,
        PRIMARY KEY(playlist_id, track_path), FOREIGN KEY(playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
        FOREIGN KEY(track_path) REFERENCES tracks(path) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_tracks_title ON tracks(title COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album COLLATE NOCASE);")
      .map_err(|e| e.to_string())?;

    // Safe additive migrations for existing user databases.
    for (column, declaration) in [
        ("artist", "TEXT NOT NULL DEFAULT ''"),
        ("album", "TEXT NOT NULL DEFAULT ''"),
        ("duration", "REAL NOT NULL DEFAULT 0"),
        ("art", "TEXT NOT NULL DEFAULT ''"),
        ("genre", "TEXT NOT NULL DEFAULT ''"),
        ("year", "INTEGER"),
        ("track_number", "INTEGER"),
        ("play_count", "INTEGER NOT NULL DEFAULT 0"),
        ("favorite", "INTEGER NOT NULL DEFAULT 0"),
        ("last_played", "INTEGER"),
    ] {
        let exists = connection
            .prepare("PRAGMA table_info(tracks)")
            .map_err(|e| e.to_string())?
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .any(|name| name == column);
        if !exists {
            connection
                .execute(
                    &format!("ALTER TABLE tracks ADD COLUMN {column} {declaration}"),
                    [],
                )
                .map_err(|e| e.to_string())?;
        }
    }
    SCHEMA_READY.store(true, Ordering::Release);
    Ok(connection)
}

fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|x| x.to_str())
        .map(|x| {
            matches!(
                x.to_ascii_lowercase().as_str(),
                "mp3" | "flac" | "wav" | "ogg" | "m4a" | "aac" | "opus" | "aiff" | "ape" | "wv"
            )
        })
        .unwrap_or(false)
}

fn embedded_art_for(path: &Path) -> String {
    let Ok(tagged) = Probe::open(path).and_then(|p| p.read()) else {
        return String::new();
    };
    let tag = tagged.primary_tag().or_else(|| tagged.first_tag());
    tag.and_then(|t| t.pictures().first())
        .map(|pic| {
            let mime = pic.mime_type().map(|m| m.as_str()).unwrap_or("image/jpeg");
            format!("data:{mime};base64,{}", STANDARD.encode(pic.data()))
        })
        .unwrap_or_default()
}

fn lyrics_from_tags(tags: &[lofty::tag::Tag]) -> String {
    // Search all metadata containers, not only the primary tag. Some MP3s
    // keep title/artist in ID3v2 but place lyrics in an APE tag.
    // ID3v2 ordinary embedded lyrics are USLT/UnsyncLyrics; Vorbis Comments
    // and MP4 generally expose their lyrics as ItemKey::Lyrics.
    for tag in tags {
        if let Some(value) = tag
            .get_string(lofty::tag::ItemKey::UnsyncLyrics)
            .filter(|value| !value.trim().is_empty())
        {
            return value.to_owned();
        }
    }
    for tag in tags {
        if let Some(value) = tag
            .get_string(lofty::tag::ItemKey::Lyrics)
            .filter(|value| !value.trim().is_empty())
        {
            return value.to_owned();
        }
    }
    String::new()
}

fn embedded_lyrics_for(path: &Path) -> String {
    let Ok(tagged) = Probe::open(path).and_then(|probe| probe.read()) else {
        return String::new();
    };
    lyrics_from_tags(tagged.tags())
}

fn metadata_for(
    path: &Path,
) -> (
    String,
    String,
    String,
    f64,
    String,
    Option<u32>,
    Option<u32>,
    String,
) {
    let fallback = path
        .file_stem()
        .and_then(|v| v.to_str())
        .unwrap_or("Unknown track")
        .replace(['_', '-'], " ");
    let Ok(tagged) = Probe::open(path).and_then(|p| p.read()) else {
        return (
            fallback,
            "Unknown artist".into(),
            "Unknown album".into(),
            0.0,
            String::new(),
            None,
            None,
            String::new(),
        );
    };
    let tag = tagged.primary_tag().or_else(|| tagged.first_tag());
    let title = tag
        .and_then(|t| t.title())
        .map(|s| s.to_string())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(fallback);
    let artist = tag
        .and_then(|t| t.artist())
        .map(|s| s.to_string())
        .unwrap_or_else(|| "Unknown artist".into());
    let album = tag
        .and_then(|t| t.album())
        .map(|s| s.to_string())
        .unwrap_or_else(|| "Unknown album".into());
    let genre = tag
        .and_then(|t| t.genre())
        .map(|s| s.to_string())
        .unwrap_or_default();
    let year = tag.and_then(|t| {
        let date = t.date()?.to_string();
        date.get(..4)?.parse::<u32>().ok()
    });
    let track = tag.and_then(|t| t.track());
    let lyrics = lyrics_from_tags(tagged.tags());
    (
        title,
        artist,
        album,
        tagged.properties().duration().as_secs_f64(),
        genre,
        year,
        track,
        lyrics,
    )
}

fn backfill_missing_embedded_lyrics(connection: &Connection) -> Result<usize, String> {
    // Run the migration only once per library database. Newly imported or
    // externally modified files are handled by the normal folder scanner.
    let completed: Option<String> = connection
        .query_row(
            "SELECT value FROM app_state WHERE key='embeddedLyricsBackfill'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    if completed.as_deref() == Some("uslt-v1") {
        return Ok(0);
    }

    // Older MFLAC versions may already have imported these files but stored
    // an empty lyrics value because ID3v2 USLT was queried using ItemKey::Lyrics.
    // Only inspect tracks with no usable cached lyrics, and never overwrite
    // sidecar/user-provided lyrics that are already present.
    let paths = {
        let mut statement = connection.prepare(
            "SELECT t.path FROM tracks t LEFT JOIN lyrics l ON l.path=t.path WHERE l.path IS NULL OR trim(l.content)=''"
        ).map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?
    };

    let mut restored = 0usize;
    for path in paths {
        let content = embedded_lyrics_for(Path::new(&path));
        if content.trim().is_empty() {
            continue;
        }
        connection.execute(
            "INSERT INTO lyrics(path,content,source,updated_at) VALUES(?1,?2,'embedded',?3) ON CONFLICT(path) DO UPDATE SET content=excluded.content,source='embedded',updated_at=excluded.updated_at",
            params![path, content, now_unix()],
        ).map_err(|error| error.to_string())?;
        restored += 1;
    }

    connection.execute(
        "INSERT INTO app_state(key,value) VALUES('embeddedLyricsBackfill','uslt-v1') ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [],
    ).map_err(|error| error.to_string())?;

    if restored > 0 {
        eprintln!("MFLAC restored embedded lyrics for {restored} previously blank track(s).");
    } else {
        eprintln!(
            "MFLAC embedded lyrics backfill complete; no previously blank embedded lyrics were found."
        );
    }
    Ok(restored)
}

fn read_tracks(connection: &Connection) -> Result<Vec<LibraryTrack>, String> {
    let mut stmt = connection.prepare("SELECT t.path,t.title,t.artist,t.album,t.extension,t.size_bytes,t.modified_at,t.added_at,t.duration,COALESCE(l.content,''),t.genre,t.year,t.track_number,t.play_count,t.favorite,t.last_played FROM tracks t LEFT JOIN lyrics l ON l.path=t.path ORDER BY t.title COLLATE NOCASE")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            let path: String = r.get(0)?;
            Ok(LibraryTrack {
                id: path.clone(),
                path,
                title: r.get(1)?,
                artist: r.get(2)?,
                album: r.get(3)?,
                extension: r.get(4)?,
                size_bytes: r.get::<_, i64>(5)?.max(0) as u64,
                modified_at: r.get(6)?,
                added_at: r.get(7)?,
                duration: r.get(8)?,
                art: String::new(),
                lyrics: r.get(9)?,
                genre: r.get(10)?,
                year: r.get(11)?,
                track_number: r.get(12)?,
                play_count: r.get::<_, i64>(13)?.max(0) as u64,
                favorite: r.get::<_, i64>(14)? != 0,
                last_played: r.get(15)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn get_library(app: AppHandle) -> Result<Vec<LibraryTrack>, String> {
    let connection = open_database(&app)?;
    backfill_missing_embedded_lyrics(&connection)?;
    read_tracks(&connection)
}

#[tauri::command(async)]
fn get_track_art(app: AppHandle, track_path: String) -> Result<String, String> {
    let connection = open_database(&app)?;
    let cached: Option<String> = connection
        .query_row(
            "SELECT art FROM tracks WHERE path=?1",
            params![track_path],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(art) = cached.filter(|value| !value.is_empty()) {
        return Ok(art);
    }
    let path = PathBuf::from(&track_path);
    let art = embedded_art_for(&path);
    if !art.is_empty() {
        connection
            .execute(
                "UPDATE tracks SET art=?1 WHERE path=?2",
                params![art, track_path],
            )
            .map_err(|e| e.to_string())?;
    }
    Ok(art)
}

#[tauri::command(async)]
fn scan_music_folder(app: AppHandle, folder_path: String) -> Result<ScanResult, String> {
    let root = PathBuf::from(&folder_path)
        .canonicalize()
        .map_err(|e| format!("Could not open the selected folder: {e}"))?;
    if !root.is_dir() {
        return Err("The selected selection is not a folder.".into());
    }
    app.asset_protocol_scope()
        .allow_directory(&root, true)
        .map_err(|e| e.to_string())?;
    let connection = open_database(&app)?;
    let root_text = root.to_string_lossy().into_owned();
    connection
        .execute(
            "INSERT OR IGNORE INTO library_roots(path) VALUES(?1)",
            params![root_text],
        )
        .map_err(|e| e.to_string())?;
    let tx = connection
        .unchecked_transaction()
        .map_err(|e| e.to_string())?;
    let mut added = 0usize;
    let mut seen = Vec::<String>::new();
    for entry in WalkDir::new(&root)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
    {
        let path = entry.path();
        if !entry.file_type().is_file() || !is_audio_file(path) {
            continue;
        }
        let Ok(meta) = fs::metadata(path) else {
            continue;
        };
        let path_text = path.to_string_lossy().into_owned();
        seen.push(path_text.clone());
        let size = meta.len().min(i64::MAX as u64) as i64;
        let extension = path
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let existing: Option<(i64, i64)> = tx
            .query_row(
                "SELECT size_bytes,modified_at FROM tracks WHERE path=?1",
                params![path_text],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if existing == Some((size, modified)) {
            let sidecar = path.with_extension("lrc");
            if let Ok(content) = fs::read_to_string(sidecar) {
                tx.execute("INSERT INTO lyrics(path,content,source,updated_at) VALUES(?1,?2,'sidecar',?3) ON CONFLICT(path) DO UPDATE SET content=excluded.content,source='sidecar',updated_at=excluded.updated_at", params![path_text,content,now_unix()]).map_err(|e| e.to_string())?;
            }
            continue;
        }
        let (title, artist, album, duration, genre, year, track_number, embedded_lyrics) =
            metadata_for(path);
        tx.execute("INSERT INTO tracks(path,title,artist,album,extension,size_bytes,modified_at,added_at,duration,genre,year,track_number) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
          ON CONFLICT(path) DO UPDATE SET title=excluded.title,artist=excluded.artist,album=excluded.album,extension=excluded.extension,size_bytes=excluded.size_bytes,modified_at=excluded.modified_at,duration=excluded.duration,genre=excluded.genre,year=excluded.year,track_number=excluded.track_number",
          params![path_text,title,artist,album,extension,size,modified,now_unix(),duration,genre,year,track_number]).map_err(|e| e.to_string())?;
        if !embedded_lyrics.trim().is_empty() {
            tx.execute("INSERT INTO lyrics(path,content,source,updated_at) VALUES(?1,?2,'embedded',?3) ON CONFLICT(path) DO UPDATE SET content=excluded.content,source='embedded',updated_at=excluded.updated_at", params![path_text,embedded_lyrics,now_unix()]).map_err(|e| e.to_string())?;
        }
        let sidecar = path.with_extension("lrc");
        if let Ok(content) = fs::read_to_string(sidecar) {
            tx.execute("INSERT INTO lyrics(path,content,source,updated_at) VALUES(?1,?2,'sidecar',?3) ON CONFLICT(path) DO UPDATE SET content=excluded.content,source='sidecar',updated_at=excluded.updated_at", params![path_text,content,now_unix()]).map_err(|e| e.to_string())?;
        }
        if existing.is_none() {
            added += 1;
        }
    }
    // Remove files that disappeared from this selected root, without touching files in other roots.
    let candidates: Vec<String> = {
        let mut stmt = tx
            .prepare("SELECT path FROM tracks WHERE path LIKE ?1")
            .map_err(|e| e.to_string())?;
        let prefix = format!("{}{}%", root_text, std::path::MAIN_SEPARATOR);
        stmt.query_map(params![prefix], |r| r.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    let seen_set: std::collections::HashSet<String> = seen.into_iter().collect();
    let mut removed = 0;
    for old in candidates {
        if !seen_set.contains(&old) && !Path::new(&old).is_file() {
            tx.execute("DELETE FROM tracks WHERE path=?1", params![old])
                .map_err(|e| e.to_string())?;
            removed += 1;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    let tracks = read_tracks(&connection)?;
    Ok(ScanResult {
        added,
        total: tracks.len(),
        removed,
        tracks,
    })
}

#[tauri::command(async)]
fn rescan_library(app: AppHandle) -> Result<Vec<LibraryTrack>, String> {
    let db = open_database(&app)?;
    let mut stmt = db
        .prepare("SELECT path FROM library_roots ORDER BY path")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    let roots = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);
    drop(db);
    for root in roots {
        if Path::new(&root).is_dir() {
            let _ = scan_music_folder(app.clone(), root)?;
        }
    }
    get_library(app)
}

#[tauri::command(async)]
fn get_library_roots(app: AppHandle) -> Result<Vec<String>, String> {
    let db = open_database(&app)?;
    let mut stmt = db
        .prepare("SELECT path FROM library_roots ORDER BY path COLLATE NOCASE")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn remove_library_root(app: AppHandle, folder_path: String) -> Result<Vec<LibraryTrack>, String> {
    let root = PathBuf::from(&folder_path)
        .canonicalize()
        .map_err(|e| format!("Could not resolve folder: {e}"))?;
    if !root.is_dir() {
        return Err("The selected path is not a folder.".into());
    }
    let root_text = root.to_string_lossy().into_owned();
    let prefix = format!("{}{}%", root_text, std::path::MAIN_SEPARATOR);
    let db = open_database(&app)?;
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM tracks WHERE path=?1 OR path LIKE ?2",
        params![root_text, prefix],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM library_roots WHERE path=?1",
        params![root_text],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    read_tracks(&db)
}

#[tauri::command(async)]
fn save_track_lyrics(app: AppHandle, track_path: String, content: String) -> Result<(), String> {
    open_database(&app)?.execute("INSERT INTO lyrics(path,content,source,updated_at) VALUES(?1,?2,'local',?3) ON CONFLICT(path) DO UPDATE SET content=excluded.content,source='local',updated_at=excluded.updated_at", params![track_path,content,now_unix()]).map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command(async)]
fn update_track_metadata(
    app: AppHandle,
    track_path: String,
    title: String,
    artist: String,
    album: String,
    genre: String,
    year: Option<u32>,
    track_number: Option<u32>,
) -> Result<(), String> {
    let path = PathBuf::from(&track_path);
    if !path.is_file() {
        return Err("The original audio file no longer exists.".into());
    }

    // Write the primary tag as well as the local database so other music players
    // can see the updated metadata. Keep unrelated tags and embedded artwork.
    let mut tagged_file = Probe::open(&path)
        .and_then(|probe| probe.read())
        .map_err(|error| format!("Could not read audio tags: {error}"))?;
    let primary_type = tagged_file.primary_tag_type();
    if tagged_file.primary_tag().is_none() {
        tagged_file.insert_tag(lofty::tag::Tag::new(primary_type));
    }
    {
        let tag = tagged_file.primary_tag_mut().ok_or_else(|| {
            "This audio format does not support writable metadata tags.".to_string()
        })?;
        tag.set_title(title.clone());
        tag.set_artist(artist.clone());
        tag.set_album(album.clone());
        tag.remove_genre();
        if !genre.trim().is_empty() {
            tag.set_genre(genre.clone());
        }
        tag.remove_key(lofty::tag::ItemKey::Year);
        tag.remove_key(lofty::tag::ItemKey::RecordingDate);
        if let Some(value) = year {
            tag.insert_text(lofty::tag::ItemKey::RecordingDate, value.to_string());
        }
        tag.remove_track();
        if let Some(value) = track_number {
            tag.set_track(value);
        }
    }
    tagged_file
        .save_to_path(&path, Default::default())
        .map_err(|error| format!("Could not write tags to the original file: {error}"))?;

    let metadata = fs::metadata(&path)
        .map_err(|e| format!("Tags were written but file details could not be refreshed: {e}"))?;
    let size = metadata.len().min(i64::MAX as u64) as i64;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0);
    open_database(&app)?.execute(
        "UPDATE tracks SET title=?1,artist=?2,album=?3,genre=?4,year=?5,track_number=?6,size_bytes=?7,modified_at=?8 WHERE path=?9",
        params![title,artist,album,genre,year,track_number,size,modified,track_path],
    ).map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command(async)]
fn toggle_favorite(app: AppHandle, track_path: String) -> Result<bool, String> {
    let db = open_database(&app)?;
    db.execute(
        "UPDATE tracks SET favorite=CASE favorite WHEN 0 THEN 1 ELSE 0 END WHERE path=?1",
        params![track_path],
    )
    .map_err(|e| e.to_string())?;
    db.query_row(
        "SELECT favorite FROM tracks WHERE path=?1",
        params![track_path],
        |r| Ok(r.get::<_, i64>(0)? != 0),
    )
    .map_err(|e| e.to_string())
}
#[tauri::command(async)]
fn record_play(app: AppHandle, track_path: String) -> Result<(), String> {
    open_database(&app)?
        .execute(
            "UPDATE tracks SET play_count=play_count+1,last_played=?1 WHERE path=?2",
            params![now_unix(), track_path],
        )
        .map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command(async)]
fn remove_library_track(app: AppHandle, track_path: String) -> Result<(), String> {
    open_database(&app)?
        .execute("DELETE FROM tracks WHERE path=?1", params![track_path])
        .map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command(async)]
fn clear_library(app: AppHandle) -> Result<(), String> {
    open_database(&app)?
        .execute("DELETE FROM tracks", [])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command(async)]
fn create_playlist(app: AppHandle, name: String) -> Result<i64, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("Playlist name cannot be empty.".into());
    }
    let db = open_database(&app)?;
    db.execute(
        "INSERT INTO playlists(name,created_at) VALUES(?1,?2)",
        params![name, now_unix()],
    )
    .map_err(|e| e.to_string())?;
    Ok(db.last_insert_rowid())
}
#[tauri::command(async)]
fn list_playlists(app: AppHandle) -> Result<serde_json::Value, String> {
    let db = open_database(&app)?;
    let mut stmt = db
        .prepare("SELECT id,name,created_at FROM playlists ORDER BY name COLLATE NOCASE")
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| Ok(serde_json::json!({"id":r.get::<_,i64>(0)?,"name":r.get::<_,String>(1)?,"createdAt":r.get::<_,i64>(2)?}))).map_err(|e| e.to_string())?;
    let mut result = Vec::new();
    for row in rows {
        let item = row.map_err(|e| e.to_string())?;
        result.push(item);
    }
    Ok(serde_json::Value::Array(result))
}
#[tauri::command(async)]
fn add_to_playlist(app: AppHandle, playlist_id: i64, track_path: String) -> Result<(), String> {
    let db = open_database(&app)?;
    let next: i64 = db
        .query_row(
            "SELECT COALESCE(MAX(position),-1)+1 FROM playlist_tracks WHERE playlist_id=?1",
            params![playlist_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    db.execute(
        "INSERT OR IGNORE INTO playlist_tracks(playlist_id,track_path,position) VALUES(?1,?2,?3)",
        params![playlist_id, track_path, next],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command(async)]
fn delete_playlist(app: AppHandle, playlist_id: i64) -> Result<(), String> {
    open_database(&app)?
        .execute("DELETE FROM playlists WHERE id=?1", params![playlist_id])
        .map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command(async)]
fn get_playlist_tracks(app: AppHandle, playlist_id: i64) -> Result<Vec<LibraryTrack>, String> {
    let db = open_database(&app)?;
    let mut stmt = db.prepare("SELECT t.path,t.title,t.artist,t.album,t.extension,t.size_bytes,t.modified_at,t.added_at,t.duration,COALESCE(l.content,''),t.genre,t.year,t.track_number,t.play_count,t.favorite,t.last_played FROM playlist_tracks p JOIN tracks t ON t.path=p.track_path LEFT JOIN lyrics l ON l.path=t.path WHERE p.playlist_id=?1 ORDER BY p.position").map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![playlist_id], |r| {
            let path: String = r.get(0)?;
            Ok(LibraryTrack {
                id: path.clone(),
                path,
                title: r.get(1)?,
                artist: r.get(2)?,
                album: r.get(3)?,
                extension: r.get(4)?,
                size_bytes: r.get::<_, i64>(5)?.max(0) as u64,
                modified_at: r.get(6)?,
                added_at: r.get(7)?,
                duration: r.get(8)?,
                art: String::new(),
                lyrics: r.get(9)?,
                genre: r.get(10)?,
                year: r.get(11)?,
                track_number: r.get(12)?,
                play_count: r.get::<_, i64>(13)?.max(0) as u64,
                favorite: r.get::<_, i64>(14)? != 0,
                last_played: r.get(15)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}
#[tauri::command(async)]
fn set_app_state(app: AppHandle, key: String, value: String) -> Result<(), String> {
    open_database(&app)?.execute("INSERT INTO app_state(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![key,value]).map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command(async)]
fn get_app_state(app: AppHandle, key: String) -> Result<Option<String>, String> {
    open_database(&app)?
        .query_row(
            "SELECT value FROM app_state WHERE key=?1",
            params![key],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn restore_backup(app: AppHandle, backup_json: String) -> Result<usize, String> {
    let value: serde_json::Value =
        serde_json::from_str(&backup_json).map_err(|e| format!("Invalid backup file: {e}"))?;
    if value.get("format").and_then(|v| v.as_str()) != Some("mflac-backup") {
        return Err("This file is not an MFLAC backup.".into());
    }
    let db = open_database(&app)?;
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut restored = 0usize;
    if let Some(items) = value.get("tracks").and_then(|v| v.as_array()) {
        for item in items {
            let Some(path) = item.get("path").and_then(|v| v.as_str()) else {
                continue;
            };
            let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let artist = item.get("artist").and_then(|v| v.as_str()).unwrap_or("");
            let album = item.get("album").and_then(|v| v.as_str()).unwrap_or("");
            let genre = item.get("genre").and_then(|v| v.as_str()).unwrap_or("");
            let favorite = item
                .get("favorite")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let year = item.get("year").and_then(|v| v.as_u64()).map(|v| v as i64);
            let track_number = item
                .get("trackNumber")
                .and_then(|v| v.as_u64())
                .map(|v| v as i64);
            let last_played = item.get("lastPlayed").and_then(|v| v.as_i64());
            let play_count = item
                .get("playCount")
                .and_then(|v| v.as_i64())
                .unwrap_or(0)
                .max(0);
            let changed=tx.execute("UPDATE tracks SET title=CASE WHEN ?1='' THEN title ELSE ?1 END,artist=CASE WHEN ?2='' THEN artist ELSE ?2 END,album=CASE WHEN ?3='' THEN album ELSE ?3 END,genre=CASE WHEN ?4='' THEN genre ELSE ?4 END,year=COALESCE(?5,year),track_number=COALESCE(?6,track_number),favorite=?7,play_count=MAX(play_count,?8),last_played=COALESCE(?9,last_played) WHERE path=?10",params![title,artist,album,genre,year,track_number,if favorite {1} else {0},play_count,last_played,path]).map_err(|e|e.to_string())?;
            if changed > 0 {
                restored += 1;
            }
            if let Some(lyrics) = item
                .get("lyrics")
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty())
            {
                tx.execute("INSERT INTO lyrics(path,content,source,updated_at) VALUES(?1,?2,'backup',?3) ON CONFLICT(path) DO UPDATE SET content=excluded.content,source='backup',updated_at=excluded.updated_at",params![path,lyrics,now_unix()]).map_err(|e|e.to_string())?;
            }
        }
    }
    if let Some(playlists) = value.get("playlists").and_then(|v| v.as_array()) {
        for playlist in playlists {
            let Some(name) = playlist
                .get("name")
                .and_then(|v| v.as_str())
                .filter(|v| !v.trim().is_empty())
            else {
                continue;
            };
            tx.execute(
                "INSERT OR IGNORE INTO playlists(name,created_at) VALUES(?1,?2)",
                params![name, now_unix()],
            )
            .map_err(|e| e.to_string())?;
            let id: i64 = tx
                .query_row(
                    "SELECT id FROM playlists WHERE name=?1",
                    params![name],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if let Some(paths) = playlist.get("tracks").and_then(|v| v.as_array()) {
                for (position, path_value) in paths.iter().enumerate() {
                    if let Some(path) = path_value.as_str() {
                        tx.execute("INSERT OR IGNORE INTO playlist_tracks(playlist_id,track_path,position) SELECT ?1,?2,?3 WHERE EXISTS(SELECT 1 FROM tracks WHERE path=?2)",params![id,path,position as i64]).map_err(|e|e.to_string())?;
                    }
                }
            }
        }
    }
    if let Some(prefs) = value.get("preferences") {
        for key in ["accent", "lowPower", "queue"] {
            if let Some(val) = prefs.get(key) {
                tx.execute("INSERT INTO app_state(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![key,val.to_string().trim_matches('"')]).map_err(|e|e.to_string())?;
            }
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(restored)
}

// MP3/FLAC decoding must not run on Rodio's real-time output-mixer path.
// Decode on a dedicated worker and feed pre-decoded PCM in bounded chunks.
const DECODE_CHUNK_SAMPLES: usize = 8_192;
// ~30 s of decoded stereo 44.1 kHz audio (~10 MB). A deep queue lets playback
// ride out Windows scheduling hiccups, disk stalls and memory-pressure paging
// while the app is in the background.
const DECODE_QUEUE_CHUNKS: usize = 320;
const DECODE_PREBUFFER_CHUNKS: usize = 32;
const UNDERRUN_SILENCE_SAMPLES: usize = 2_048;

struct BufferedDecoderSource {
    receiver: mpsc::Receiver<Vec<f32>>,
    current: std::vec::IntoIter<f32>,
    silence_remaining: usize,
    channels: u16,
    sample_rate: u32,
    duration: Option<Duration>,
    underruns: Arc<AtomicU64>,
}

impl Iterator for BufferedDecoderSource {
    type Item = f32;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            if let Some(sample) = self.current.next() {
                return Some(sample);
            }

            if self.silence_remaining > 0 {
                self.silence_remaining -= 1;
                return Some(0.0);
            }

            match self.receiver.try_recv() {
                Ok(samples) => self.current = samples.into_iter(),
                Err(TryRecvError::Empty) => {
                    self.underruns.fetch_add(1, Ordering::Relaxed);
                    self.silence_remaining = UNDERRUN_SILENCE_SAMPLES.saturating_sub(1);
                    return Some(0.0);
                }
                Err(TryRecvError::Disconnected) => return None,
            }
        }
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        (0, None)
    }
}

impl Source for BufferedDecoderSource {
    fn current_span_len(&self) -> Option<usize> {
        None
    }

    fn channels(&self) -> u16 {
        self.channels
    }

    fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    fn total_duration(&self) -> Option<Duration> {
        self.duration
    }
}

// Windows scheduling helpers.
//
// Why this matters: when MFLAC is minimized or sits behind another window, Windows 10/11
// can place the whole process in "EcoQoS" (power throttling): threads are pushed to a low
// clock / efficiency state. On a weak 4 GB laptop that starves the decoder and the audio
// callback and shows up as stutter *only in the background*. We opt the process out of
// that throttling and register the decoder with MMCSS ("Audio" class) so the scheduler
// treats it like a media thread.
#[cfg(target_os = "windows")]
mod win_sched {
    use std::ffi::c_void;

    #[repr(C)]
    struct PowerThrottlingState {
        version: u32,
        control_mask: u32,
        state_mask: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn GetCurrentThread() -> *mut c_void;
        fn SetPriorityClass(process: *mut c_void, class: u32) -> i32;
        fn SetThreadPriority(thread: *mut c_void, priority: i32) -> i32;
        fn SetProcessInformation(
            process: *mut c_void,
            class: i32,
            info: *const c_void,
            size: u32,
        ) -> i32;
        fn SetThreadInformation(
            thread: *mut c_void,
            class: i32,
            info: *const c_void,
            size: u32,
        ) -> i32;
    }

    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoInitializeEx(reserved: *mut c_void, coinit: u32) -> i32;
    }

    /// Initialise COM (multithreaded) on the calling thread; required before WinRT/SMTC calls.
    pub fn init_com_multithreaded() {
        unsafe {
            CoInitializeEx(std::ptr::null_mut(), 0);
        }
    }

    #[link(name = "avrt")]
    unsafe extern "system" {
        fn AvSetMmThreadCharacteristicsW(task: *const u16, index: *mut u32) -> *mut c_void;
    }

    const PROCESS_POWER_THROTTLING: i32 = 4;
    const THREAD_POWER_THROTTLING: i32 = 3;
    const THROTTLING_VERSION: u32 = 1;
    // EXECUTION_SPEED (0x1) | IGNORE_TIMER_RESOLUTION (0x4), with StateMask 0 = "never throttle".
    const THROTTLING_MASK: u32 = 0x1 | 0x4;
    const ABOVE_NORMAL_PRIORITY_CLASS: u32 = 0x0000_8000;
    const THREAD_PRIORITY_ABOVE_NORMAL: i32 = 1;

    pub fn tune_process() {
        let state = PowerThrottlingState {
            version: THROTTLING_VERSION,
            control_mask: THROTTLING_MASK,
            state_mask: 0,
        };
        let size = std::mem::size_of::<PowerThrottlingState>() as u32;
        let ok = unsafe {
            SetProcessInformation(
                GetCurrentProcess(),
                PROCESS_POWER_THROTTLING,
                &state as *const PowerThrottlingState as *const c_void,
                size,
            )
        };
        if ok == 0 {
            eprintln!("MFLAC: could not opt out of process power throttling.");
        } else {
            eprintln!("MFLAC: process power throttling disabled (background playback stays at full speed).");
        }
        // Modest boost over other normal apps; never REALTIME.
        unsafe {
            SetPriorityClass(GetCurrentProcess(), ABOVE_NORMAL_PRIORITY_CLASS);
        }
    }

    pub fn tune_audio_thread(label: &str) {
        let state = PowerThrottlingState {
            version: THROTTLING_VERSION,
            control_mask: THROTTLING_MASK,
            state_mask: 0,
        };
        let size = std::mem::size_of::<PowerThrottlingState>() as u32;
        unsafe {
            SetThreadInformation(
                GetCurrentThread(),
                THREAD_POWER_THROTTLING,
                &state as *const PowerThrottlingState as *const c_void,
                size,
            );
            SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
        }
        let task: Vec<u16> = "Audio\0".encode_utf16().collect();
        let mut index: u32 = 0;
        let handle = unsafe { AvSetMmThreadCharacteristicsW(task.as_ptr(), &mut index) };
        if handle.is_null() {
            eprintln!("MFLAC {label}: MMCSS registration unavailable; using above-normal priority.");
        } else {
            eprintln!("MFLAC {label}: registered with MMCSS (Audio) + above-normal priority.");
        }
    }
}

#[cfg(target_os = "windows")]
fn set_decoder_thread_priority() {
    win_sched::tune_audio_thread("decoder");
}

#[cfg(not(target_os = "windows"))]
fn set_decoder_thread_priority() {}

fn tune_process_for_background_audio() {
    #[cfg(target_os = "windows")]
    win_sched::tune_process();
}

fn prepare_buffered_decoder(
    path: &str,
    seek_to: Duration,
) -> Result<
    (
        BufferedDecoderSource,
        u32,
        u16,
        Option<Duration>,
        Arc<AtomicU64>,
    ),
    String,
> {
    let file = fs::File::open(path).map_err(|e| format!("Could not open audio file: {e}"))?;
    let mut decoder = Decoder::try_from(BufReader::with_capacity(256 * 1024, file))
        .map_err(|e| format!("Could not decode audio file: {e}"))?;

    let sample_rate = decoder.sample_rate();
    let channels = decoder.channels();
    let total_duration = decoder.total_duration();

    if !seek_to.is_zero() {
        decoder
            .try_seek(seek_to)
            .map_err(|e| format!("Could not seek in audio file: {e}"))?;
    }

    let (chunk_sender, chunk_receiver) = mpsc::sync_channel::<Vec<f32>>(DECODE_QUEUE_CHUNKS);
    let (ready_sender, ready_receiver) = mpsc::channel::<()>();
    let underruns = Arc::new(AtomicU64::new(0));

    thread::Builder::new()
        .name("mflac-decoder".into())
        .spawn(move || {
            set_decoder_thread_priority();
            let mut chunk = Vec::with_capacity(DECODE_CHUNK_SAMPLES);
            let mut chunks_sent = 0usize;
            let mut ready_signalled = false;

            for sample in decoder {
                chunk.push(sample);
                if chunk.len() >= DECODE_CHUNK_SAMPLES {
                    let completed =
                        std::mem::replace(&mut chunk, Vec::with_capacity(DECODE_CHUNK_SAMPLES));
                    if chunk_sender.send(completed).is_err() {
                        return;
                    }
                    chunks_sent += 1;

                    if !ready_signalled && chunks_sent >= DECODE_PREBUFFER_CHUNKS {
                        let _ = ready_sender.send(());
                        ready_signalled = true;
                    }
                }
            }

            if !chunk.is_empty() && chunk_sender.send(chunk).is_err() {
                return;
            }

            // Short files may finish before filling the normal prebuffer.
            if !ready_signalled {
                let _ = ready_sender.send(());
            }
        })
        .map_err(|e| format!("Could not start the audio decoder worker: {e}"))?;

    ready_receiver
        .recv_timeout(Duration::from_secs(5))
        .map_err(|e| format!("Audio decoder did not prepare its playback buffer: {e}"))?;

    let source = BufferedDecoderSource {
        receiver: chunk_receiver,
        current: Vec::new().into_iter(),
        silence_remaining: 0,
        channels,
        sample_rate,
        duration: total_duration,
        underruns: Arc::clone(&underruns),
    };

    Ok((source, sample_rate, channels, total_duration, underruns))
}

enum AudioCommand {
    Play(String, mpsc::Sender<Result<AudioStatus, String>>),
    Pause(mpsc::Sender<Result<(), String>>),
    Resume(mpsc::Sender<Result<(), String>>),
    Stop(mpsc::Sender<Result<(), String>>),
    Seek(f64, mpsc::Sender<Result<(), String>>),
    Volume(f32, mpsc::Sender<Result<(), String>>),
    Speed(f32, mpsc::Sender<Result<(), String>>),
    Status(mpsc::Sender<AudioStatus>),
}

struct AudioEngine {
    sender: mpsc::Sender<AudioCommand>,
}

impl AudioEngine {
    fn new() -> Self {
        let (sender, receiver) = mpsc::channel::<AudioCommand>();
        thread::Builder::new()
            .name("mflac-audio-engine".into())
            .spawn(move || audio_worker(receiver))
            .expect("could not start MFLAC audio worker");
        Self { sender }
    }

    fn play(&self, path: String) -> Result<AudioStatus, String> {
        let (tx, rx) = mpsc::channel();
        self.sender
            .send(AudioCommand::Play(path, tx))
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    fn unit_command(
        &self,
        build: impl FnOnce(mpsc::Sender<Result<(), String>>) -> AudioCommand,
    ) -> Result<(), String> {
        let (tx, rx) = mpsc::channel();
        self.sender.send(build(tx)).map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }

    fn status(&self) -> Result<AudioStatus, String> {
        let (tx, rx) = mpsc::channel();
        self.sender
            .send(AudioCommand::Status(tx))
            .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())
    }
}

impl Drop for AudioEngine {
    fn drop(&mut self) {
        // A final stop is also sent during state teardown, covering exits that
        // do not originate from the main window's close button.
        let (tx, rx) = mpsc::channel();
        if self.sender.send(AudioCommand::Stop(tx)).is_ok() {
            let _ = rx.recv_timeout(Duration::from_millis(500));
        }
    }
}

// ── Output-device following ──────────────────────────────────────────────────
// The audio stream is bound to whichever device was the Windows default when it was opened.
// Without these helpers, connecting Bluetooth headphones while MFLAC! is running left the
// sound on the old speakers until the app was restarted.
static FOLLOW_OUTPUT: AtomicBool = AtomicBool::new(true);
const DEVICE_CHECK_INTERVAL: Duration = Duration::from_millis(1500);

fn default_output_name() -> Option<String> {
    use cpal::traits::{DeviceTrait, HostTrait};
    cpal::default_host()
        .default_output_device()
        .and_then(|device| device.name().ok())
}

fn output_device_exists(name: &str) -> bool {
    use cpal::traits::{DeviceTrait, HostTrait};
    cpal::default_host()
        .output_devices()
        .map(|mut devices| devices.any(|device| device.name().map(|n| n == name).unwrap_or(false)))
        .unwrap_or(false)
}

fn open_output_stream(failed: &Arc<AtomicBool>) -> Result<rodio::OutputStream, String> {
    // A larger device buffer tolerates late scheduling of the audio callback (the usual
    // cause of background crackle on slow CPUs). Try big first, then smaller, then default.
    let preferred = [8192u32, 4096, 2048].iter().find_map(|&frames| {
        let flag = Arc::clone(failed);
        OutputStreamBuilder::from_default_device()
            .and_then(|builder| {
                builder
                    .with_buffer_size(cpal::BufferSize::Fixed(frames))
                    .with_error_callback(move |error| {
                        eprintln!("MFLAC audio output error: {error}");
                        if matches!(error, cpal::StreamError::DeviceNotAvailable) {
                            flag.store(true, Ordering::Relaxed);
                        }
                    })
                    .open_stream()
            })
            .map_err(|error| eprintln!("MFLAC: {frames}-frame output buffer unavailable ({error})."))
            .ok()
    });
    match preferred {
        Some(stream) => Ok(stream),
        None => {
            eprintln!("MFLAC: preferred output buffers unavailable; using device defaults.");
            OutputStreamBuilder::open_default_stream().map_err(|error| error.to_string())
        }
    }
}

#[tauri::command]
fn set_follow_output_device(enabled: bool) {
    FOLLOW_OUTPUT.store(enabled, Ordering::Relaxed);
}

fn audio_worker(receiver: mpsc::Receiver<AudioCommand>) {
    // Keep the CPAL stream on this dedicated worker thread. The decoder itself
    // runs on a second thread and supplies a bounded queue of decoded PCM data.
    set_decoder_thread_priority();
    let output_failed = Arc::new(AtomicBool::new(false));
    let (mut output_stream, mut device_error) = match open_output_stream(&output_failed) {
        Ok(stream) => {
            eprintln!(
                "MFLAC audio output ready; buffer: {:?}",
                stream.config().buffer_size()
            );
            (Some(stream), None)
        }
        Err(error) => (None, Some(error)),
    };
    let mut active_device_name = default_output_name();
    let mut last_device_check = Instant::now();

    let mut sink: Option<Sink> = None;
    let mut current_path = String::new();
    let mut duration = 0.0_f64;
    let mut position_offset = 0.0_f64;
    let mut volume = 0.8_f32;
    let mut speed = 1.0_f32;
    let mut underrun_counter: Option<Arc<AtomicU64>> = None;
    let mut reported_underruns = 0u64;

    loop {
        let command = match receiver.recv_timeout(DEVICE_CHECK_INTERVAL) {
            Ok(command) => Some(command),
            Err(mpsc::RecvTimeoutError::Timeout) => None,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
        let is_play = matches!(command, Some(AudioCommand::Play(..)));

        // Follow the Windows default output device (e.g. Bluetooth headphones connecting).
        if FOLLOW_OUTPUT.load(Ordering::Relaxed)
            && (is_play || last_device_check.elapsed() >= DEVICE_CHECK_INTERVAL)
        {
            last_device_check = Instant::now();
            let current_name = default_output_name();
            let stream_lost = output_failed.swap(false, Ordering::Relaxed);
            let default_changed = current_name.is_some() && current_name != active_device_name;
            let needs_stream = output_stream.is_none() && current_name.is_some();
            if default_changed || stream_lost || needs_stream {
                eprintln!(
                    "MFLAC: output device change detected ({:?} -> {:?}); switching.",
                    active_device_name, current_name
                );
                let previous_name = active_device_name.clone();
                let previous_still_present = previous_name
                    .as_deref()
                    .map(output_device_exists)
                    .unwrap_or(false);
                let was_paused = sink.as_ref().map(|player| player.is_paused()).unwrap_or(false);
                let had_track = !current_path.is_empty()
                    && sink.as_ref().map(|player| !player.empty()).unwrap_or(false);
                let resume_at = {
                    let raw = position_offset
                        + sink
                            .as_ref()
                            .map(|player| player.get_pos().as_secs_f64())
                            .unwrap_or(0.0);
                    if duration > 0.0 { raw.min(duration) } else { raw }
                };
                if let Some(old) = sink.take() {
                    old.stop();
                }
                output_stream = None; // release the old device before opening the new one
                match open_output_stream(&output_failed) {
                    Ok(stream) => {
                        eprintln!(
                            "MFLAC audio output switched; buffer: {:?}",
                            stream.config().buffer_size()
                        );
                        output_stream = Some(stream);
                        device_error = None;
                        active_device_name = default_output_name();
                    }
                    Err(error) => {
                        device_error = Some(error);
                        active_device_name = None; // try again on the next check
                    }
                }
                if let (Some(stream), true) = (output_stream.as_ref(), had_track && !is_play) {
                    let decoder_position =
                        Duration::from_secs_f64((resume_at * speed as f64).max(0.0));
                    match prepare_buffered_decoder(&current_path, decoder_position) {
                        Ok((source, _, _, _, underruns)) => {
                            let next_sink = Sink::connect_new(stream.mixer());
                            next_sink.set_volume(volume);
                            next_sink.set_speed(speed);
                            next_sink.append(source);
                            next_sink.play();
                            // If the old device vanished (headphones switched off), pause
                            // rather than suddenly playing out loud on the speakers.
                            let device_vanished = previous_name.is_some() && !previous_still_present;
                            if was_paused || device_vanished {
                                next_sink.pause();
                            }
                            sink = Some(next_sink);
                            position_offset = resume_at;
                            underrun_counter = Some(underruns);
                            reported_underruns = 0;
                        }
                        Err(error) => {
                            eprintln!("MFLAC: could not resume playback on the new device: {error}")
                        }
                    }
                }
            }
        }

        let Some(command) = command else {
            continue;
        };
        match command {
            AudioCommand::Play(path, reply) => {
                let result = (|| {
                    let stream = output_stream.as_ref().ok_or_else(|| {
                        device_error
                            .clone()
                            .unwrap_or_else(|| "No audio output device is available.".into())
                    })?;
                    let (source, source_rate, source_channels, source_duration, underruns) =
                        prepare_buffered_decoder(&path, Duration::ZERO)?;
                    duration = source_duration
                        .map(|value| value.as_secs_f64() / speed as f64)
                        .unwrap_or(0.0);

                    eprintln!(
                        "MFLAC buffered decoder ready: {} Hz, {} channel(s), {:.1}s; prebuffered {} PCM chunks — {}",
                        source_rate, source_channels, duration, DECODE_PREBUFFER_CHUNKS, path
                    );

                    let next_sink = Sink::connect_new(stream.mixer());
                    next_sink.set_volume(volume);
                    next_sink.set_speed(speed);
                    next_sink.append(source);
                    next_sink.play();
                    if let Some(old) = sink.replace(next_sink) {
                        old.stop();
                    }

                    current_path = path;
                    position_offset = 0.0;
                    underrun_counter = Some(underruns);
                    reported_underruns = 0;
                    Ok(audio_snapshot(
                        sink.as_ref(),
                        &current_path,
                        duration,
                        volume,
                        position_offset,
                    ))
                })();
                let _ = reply.send(result);
            }
            AudioCommand::Pause(reply) => {
                if let Some(player) = &sink {
                    player.pause();
                }
                let _ = reply.send(Ok(()));
            }
            AudioCommand::Resume(reply) => {
                if let Some(player) = &sink {
                    player.play();
                }
                let _ = reply.send(Ok(()));
            }
            AudioCommand::Stop(reply) => {
                if let Some(player) = sink.take() {
                    player.stop();
                }
                current_path.clear();
                duration = 0.0;
                position_offset = 0.0;
                underrun_counter = None;
                reported_underruns = 0;
                let _ = reply.send(Ok(()));
            }
            AudioCommand::Seek(seconds, reply) => {
                let result = (|| {
                    if current_path.is_empty() {
                        return Ok(());
                    }
                    let stream = output_stream.as_ref().ok_or_else(|| {
                        device_error
                            .clone()
                            .unwrap_or_else(|| "No audio output device is available.".into())
                    })?;
                    let requested = if seconds.is_finite() {
                        seconds.max(0.0)
                    } else {
                        0.0
                    };
                    let safe_seconds = if duration > 0.0 {
                        requested.min(duration)
                    } else {
                        requested
                    };
                    // Rodio's timeline is speed-adjusted; convert it back to the
                    // encoded-file timeline before seeking the background decoder.
                    let decoder_position =
                        Duration::from_secs_f64((safe_seconds * speed as f64).max(0.0));
                    let was_paused = sink
                        .as_ref()
                        .map(|player| player.is_paused())
                        .unwrap_or(false);
                    let (source, source_rate, source_channels, _, underruns) =
                        prepare_buffered_decoder(&current_path, decoder_position)?;

                    let next_sink = Sink::connect_new(stream.mixer());
                    next_sink.set_volume(volume);
                    next_sink.set_speed(speed);
                    next_sink.append(source);
                    next_sink.play();
                    if was_paused {
                        next_sink.pause();
                    }
                    if let Some(old) = sink.replace(next_sink) {
                        old.stop();
                    }

                    position_offset = safe_seconds;
                    underrun_counter = Some(underruns);
                    reported_underruns = 0;
                    eprintln!(
                        "MFLAC buffered seek prepared at {:.2}s (decoder {:.2}s), {} Hz, {} channel(s)",
                        safe_seconds,
                        decoder_position.as_secs_f64(),
                        source_rate,
                        source_channels
                    );
                    Ok(())
                })();
                let _ = reply.send(result);
            }
            AudioCommand::Volume(value, reply) => {
                volume = value.clamp(0.0, 1.0);
                if let Some(player) = &sink {
                    player.set_volume(volume);
                }
                let _ = reply.send(Ok(()));
            }
            AudioCommand::Speed(value, reply) => {
                let next_speed = value.clamp(0.5, 2.0);
                if speed > 0.0 {
                    duration *= speed as f64 / next_speed as f64;
                }
                speed = next_speed;
                if let Some(player) = &sink {
                    player.set_speed(speed);
                }
                let _ = reply.send(Ok(()));
            }
            AudioCommand::Status(reply) => {
                if let Some(counter) = &underrun_counter {
                    let current = counter.load(Ordering::Relaxed);
                    if current > reported_underruns {
                        eprintln!(
                            "MFLAC decoder buffer underruns: {} (new: {})",
                            current,
                            current - reported_underruns
                        );
                        reported_underruns = current;
                    }
                }
                let _ = reply.send(audio_snapshot(
                    sink.as_ref(),
                    &current_path,
                    duration,
                    volume,
                    position_offset,
                ));
            }
        }
    }
}

fn audio_snapshot(
    sink: Option<&Sink>,
    path: &str,
    duration: f64,
    volume: f32,
    position_offset: f64,
) -> AudioStatus {
    let position = position_offset
        + sink
            .map(|player| player.get_pos().as_secs_f64())
            .unwrap_or(0.0);
    let ended = sink
        .map(|player| player.empty() && !path.is_empty())
        .unwrap_or(false);
    AudioStatus {
        playing: sink
            .map(|player| !player.is_paused() && !player.empty())
            .unwrap_or(false),
        position,
        duration,
        volume,
        ended,
        path: path.to_string(),
    }
}

#[tauri::command(async)]
fn audio_play(state: State<'_, AudioEngine>, track_path: String) -> Result<AudioStatus, String> {
    state.play(track_path)
}
#[tauri::command(async)]
fn audio_pause(state: State<'_, AudioEngine>) -> Result<(), String> {
    state.unit_command(AudioCommand::Pause)
}
#[tauri::command(async)]
fn audio_resume(state: State<'_, AudioEngine>) -> Result<(), String> {
    state.unit_command(AudioCommand::Resume)
}
#[tauri::command(async)]
fn audio_stop(state: State<'_, AudioEngine>) -> Result<(), String> {
    state.unit_command(AudioCommand::Stop)
}
#[tauri::command(async)]
fn audio_seek(state: State<'_, AudioEngine>, seconds: f64) -> Result<(), String> {
    state.unit_command(|reply| AudioCommand::Seek(seconds, reply))
}
#[tauri::command(async)]
fn audio_set_volume(state: State<'_, AudioEngine>, volume: f32) -> Result<(), String> {
    state.unit_command(|reply| AudioCommand::Volume(volume, reply))
}
#[tauri::command(async)]
fn audio_set_speed(state: State<'_, AudioEngine>, speed: f32) -> Result<(), String> {
    state.unit_command(|reply| AudioCommand::Speed(speed, reply))
}
#[tauri::command(async)]
fn audio_status(state: State<'_, AudioEngine>) -> Result<AudioStatus, String> {
    state.status()
}

// The mini-player and lyrics windows are declared in tauri.conf.json with "create": false,
// so their WebView2 renderers (roughly 100-200 MB each) are not started until first use.
// On a 4 GB machine that memory is the difference between smooth audio and paging stalls.
fn ensure_window(app: &AppHandle, label: &str) -> Result<tauri::WebviewWindow, String> {
    if let Some(window) = app.get_webview_window(label) {
        return Ok(window);
    }
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == label)
        .cloned()
        .ok_or_else(|| format!("No window configuration named '{label}' was found."))?;
    tauri::WebviewWindowBuilder::from_config(app, &config)
        .map_err(|error| format!("Could not prepare the {label} window: {error}"))?
        .build()
        .map_err(|error| format!("Could not create the {label} window: {error}"))
}

#[tauri::command]
async fn set_mini_player_visible(app: AppHandle, visible: bool, focus: bool) -> Result<(), String> {
    // Reuse the mini-player declared in tauri.conf.json. This restores the
    // stable startup-created WebView lifecycle used by the earlier working build.
    if !visible {
        let Some(mini) = app.get_webview_window("mini") else {
            return Ok(());
        };
        mini.hide()
            .map_err(|error| format!("Could not hide mini-player: {error}"))?;
        return Ok(());
    }
    let mini = ensure_window(&app, "mini")?;

    // Recover from saved coordinates that point to a disconnected monitor or
    // outside the current desktop. Keep a valid user-selected position.
    let monitors = mini.available_monitors().unwrap_or_default();
    let outer_size = mini.outer_size().ok();
    let (window_width, window_height) = outer_size
        .map(|size| (size.width.max(1) as i64, size.height.max(1) as i64))
        .unwrap_or((300, 80));

    let saved_position: Option<(i32, i32)> = open_database(&app).ok().and_then(|db| {
        let saved: Option<String> = db
            .query_row(
                "SELECT value FROM app_state WHERE key='miniWindowPosition'",
                [],
                |row| row.get(0),
            )
            .optional()
            .ok()
            .flatten();
        saved
            .and_then(|value| serde_json::from_str::<serde_json::Value>(&value).ok())
            .and_then(|value| {
                Some((
                    value.get("x")?.as_i64()? as i32,
                    value.get("y")?.as_i64()? as i32,
                ))
            })
    });

    let saved_is_visible = saved_position
        .map(|(x, y)| {
            monitors.iter().any(|monitor| {
                let origin = monitor.position();
                let size = monitor.size();
                let left = origin.x as i64;
                let top = origin.y as i64;
                let right = left + size.width as i64;
                let bottom = top + size.height as i64;
                let overlap_width =
                    ((x as i64 + window_width).min(right) - (x as i64).max(left)).max(0);
                let overlap_height =
                    ((y as i64 + window_height).min(bottom) - (y as i64).max(top)).max(0);
                overlap_width >= (window_width * 2 / 3).max(100)
                    && overlap_height >= (window_height * 2 / 3).max(24)
            })
        })
        .unwrap_or(false);

    if saved_is_visible {
        if let Some((x, y)) = saved_position {
            mini.set_position(tauri::PhysicalPosition::new(x, y))
                .map_err(|error| format!("Could not restore mini-player position: {error}"))?;
        }
    } else if let Some(monitor) = mini.primary_monitor().ok().flatten() {
        let origin = monitor.position();
        let size = monitor.size();
        let x = (origin.x as i64 + size.width as i64 - window_width - 28).max(origin.x as i64 + 12)
            as i32;
        let y = origin.y.saturating_add(42);
        mini.set_position(tauri::PhysicalPosition::new(x, y))
            .map_err(|error| {
                format!("Could not place mini-player on the primary display: {error}")
            })?;
    } else {
        mini.center()
            .map_err(|error| format!("Could not center mini-player: {error}"))?;
    }

    // Reapply the native visibility/focus flags on every open. This is useful
    // after the window has been minimized or covered by the main window.
    mini.set_skip_taskbar(false)
        .map_err(|error| format!("Could not show mini-player in the taskbar: {error}"))?;
    mini.set_always_on_top(true)
        .map_err(|error| format!("Could not raise mini-player: {error}"))?;
    let _ = mini.unminimize();
    mini.show()
        .map_err(|error| format!("Could not show mini-player: {error}"))?;
    mini.set_always_on_top(true)
        .map_err(|error| format!("Could not raise mini-player: {error}"))?;
    if focus {
        mini.set_focus()
            .map_err(|error| format!("Could not focus mini-player: {error}"))?;
    }
    Ok(())
}

#[tauri::command]
async fn set_lyrics_window_visible(
    app: AppHandle,
    visible: bool,
    focus: bool,
) -> Result<(), String> {
    // The lyrics view is also declared at startup and reused, avoiding another
    // runtime-created WebView path. Fullscreen is enabled only while shown.
    if !visible {
        // Closing (not just hiding) releases the fullscreen WebView and its memory.
        // It is recreated on the next open.
        if let Some(lyrics) = app.get_webview_window("lyrics") {
            let _ = lyrics.set_fullscreen(false);
            lyrics
                .close()
                .map_err(|error| format!("Could not close lyrics window: {error}"))?;
        }
        return Ok(());
    }
    let lyrics = ensure_window(&app, "lyrics")?;

    if visible {
        let _ = lyrics.unminimize();
        lyrics
            .set_fullscreen(true)
            .map_err(|error| format!("Could not enter fullscreen lyrics mode: {error}"))?;
        lyrics
            .show()
            .map_err(|error| format!("Could not show lyrics window: {error}"))?;
        if focus {
            lyrics
                .set_focus()
                .map_err(|error| format!("Could not focus lyrics window: {error}"))?;
        }
    }
    Ok(())
}

#[tauri::command(async)]
fn add_many_to_playlist(
    app: AppHandle,
    playlist_id: i64,
    track_paths: Vec<String>,
) -> Result<usize, String> {
    let db = open_database(&app)?;
    let tx = db
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    let mut next: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(position),-1)+1 FROM playlist_tracks WHERE playlist_id=?1",
            params![playlist_id],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    let mut inserted = 0usize;
    for path in track_paths {
        let changed = tx.execute(
            "INSERT OR IGNORE INTO playlist_tracks(playlist_id,track_path,position) SELECT ?1,?2,?3 WHERE EXISTS(SELECT 1 FROM tracks WHERE path=?2)",
            params![playlist_id, path, next]
        ).map_err(|error| error.to_string())?;
        if changed > 0 {
            inserted += 1;
            next += 1;
        }
    }
    tx.commit().map_err(|error| error.to_string())?;
    Ok(inserted)
}

#[tauri::command(async)]
fn set_many_favorites(
    app: AppHandle,
    track_paths: Vec<String>,
    favorite: bool,
) -> Result<usize, String> {
    let db = open_database(&app)?;
    let tx = db
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    let mut changed = 0usize;
    for path in track_paths {
        changed += tx
            .execute(
                "UPDATE tracks SET favorite=?1 WHERE path=?2",
                params![if favorite { 1 } else { 0 }, path],
            )
            .map_err(|error| error.to_string())?;
    }
    tx.commit().map_err(|error| error.to_string())?;
    Ok(changed)
}

#[tauri::command(async)]
fn remove_library_tracks(app: AppHandle, track_paths: Vec<String>) -> Result<usize, String> {
    let db = open_database(&app)?;
    let tx = db
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    let mut removed = 0usize;
    for path in track_paths {
        removed += tx
            .execute("DELETE FROM tracks WHERE path=?1", params![path])
            .map_err(|error| error.to_string())?;
    }
    tx.commit().map_err(|error| error.to_string())?;
    Ok(removed)
}

// ── System media controls (Windows SMTC) ─────────────────────────────────────
// Registers MFLAC! with Windows' System Media Transport Controls so that keyboard media
// keys, Bluetooth headset buttons and a touchpad gesture mapped to "Play/pause" (Settings ->
// Bluetooth & devices -> Touchpad -> Three-finger gestures -> Taps) control playback, and the
// Windows volume pop-up shows the current track. The key presses are forwarded to the web UI
// as a "mflac:media-key" event so that queue, shuffle and sort order are all respected.
enum MediaMessage {
    Update {
        title: String,
        artist: String,
        album: String,
        playing: bool,
        has_track: bool,
        position: f64,
        duration: f64,
    },
}

struct MediaBridge {
    sender: std::sync::Mutex<Option<mpsc::Sender<MediaMessage>>>,
}

#[cfg(target_os = "windows")]
fn start_media_controls(app: &AppHandle, bridge: &MediaBridge) {
    use souvlaki::{
        MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, MediaPosition,
        PlatformConfig,
    };

    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Ok(hwnd) = window.hwnd() else {
        eprintln!("MFLAC: no window handle for media controls.");
        return;
    };
    let hwnd_value = hwnd.0 as usize;
    let (sender, receiver) = mpsc::channel::<MediaMessage>();
    if let Ok(mut slot) = bridge.sender.lock() {
        *slot = Some(sender);
    }
    let app_handle = app.clone();

    let spawned = thread::Builder::new()
        .name("mflac-media-controls".into())
        .spawn(move || {
            win_sched::init_com_multithreaded();
            let config = PlatformConfig {
                dbus_name: "mflac",
                display_name: "MFLAC!",
                hwnd: Some(hwnd_value as *mut std::ffi::c_void),
            };
            let mut controls = match MediaControls::new(config) {
                Ok(controls) => controls,
                Err(error) => {
                    eprintln!("MFLAC: media controls unavailable: {error:?}");
                    return;
                }
            };
            let event_handle = app_handle.clone();
            let attached = controls.attach(move |event| {
                let action = match event {
                    MediaControlEvent::Play => "play",
                    MediaControlEvent::Pause => "pause",
                    MediaControlEvent::Toggle => "toggle",
                    MediaControlEvent::Next => "next",
                    MediaControlEvent::Previous => "previous",
                    MediaControlEvent::Stop => "stop",
                    _ => return,
                };
                let _ = event_handle.emit("mflac:media-key", action);
            });
            if let Err(error) = attached {
                eprintln!("MFLAC: could not attach media key handler: {error:?}");
                return;
            }
            eprintln!("MFLAC: media keys / SMTC ready.");

            let mut last_track_key = String::new();
            while let Ok(message) = receiver.recv() {
                let MediaMessage::Update {
                    title,
                    artist,
                    album,
                    playing,
                    has_track,
                    position,
                    duration,
                } = message;
                if !has_track {
                    let _ = controls.set_playback(MediaPlayback::Stopped);
                    last_track_key.clear();
                    continue;
                }
                let track_key = format!("{title}\u{1}{artist}\u{1}{album}");
                if track_key != last_track_key {
                    let _ = controls.set_metadata(MediaMetadata {
                        title: Some(title.as_str()),
                        artist: Some(artist.as_str()),
                        album: Some(album.as_str()),
                        cover_url: None,
                        duration: if duration > 0.0 {
                            Some(Duration::from_secs_f64(duration))
                        } else {
                            None
                        },
                    });
                    last_track_key = track_key;
                }
                let progress = Some(MediaPosition(Duration::from_secs_f64(position.max(0.0))));
                let _ = controls.set_playback(if playing {
                    MediaPlayback::Playing { progress }
                } else {
                    MediaPlayback::Paused { progress }
                });
            }
        });
    if let Err(error) = spawned {
        eprintln!("MFLAC: could not start the media controls thread: {error}");
    }
}

#[cfg(not(target_os = "windows"))]
fn start_media_controls(_app: &AppHandle, _bridge: &MediaBridge) {}

// ── WebView2 memory control ──────────────────────────────────────────────────
// WebView2 (runtime 114+) exposes a "memory usage target level". Setting it to Low while the
// window cannot be seen (minimised / hidden) lets the browser trim caches and renderer memory;
// Normal restores it. Music plays in Rust, so playback is unaffected. On an older runtime the
// interface is missing and this quietly does nothing.
#[tauri::command(async)]
fn set_webview_memory_mode(window: tauri::WebviewWindow, low: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        window
            .with_webview(move |webview| {
                use webview2_com::Microsoft::Web::WebView2::Win32::{
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL, ICoreWebView2_19,
                };
                use windows::core::Interface;
                unsafe {
                    if let Ok(core) = webview.controller().CoreWebView2() {
                        if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                            let level = if low {
                                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                            } else {
                                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                            };
                            let _ = core19.SetMemoryUsageTargetLevel(level);
                        }
                    }
                }
            })
            .map_err(|error| error.to_string())?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, low);
    }
    Ok(())
}

// The mini-player window is created on first use and merely hidden afterwards. A hidden window
// still owns a whole WebView2 renderer process, so close it after it has stayed hidden for a
// while; it is recreated transparently the next time it is needed.
fn start_idle_window_reaper(app: &AppHandle) {
    let handle = app.clone();
    let spawned = thread::Builder::new()
        .name("mflac-idle-windows".into())
        .spawn(move || {
            let mut hidden_since: Option<Instant> = None;
            loop {
                thread::sleep(Duration::from_secs(15));
                match handle.get_webview_window("mini") {
                    Some(mini) if !mini.is_visible().unwrap_or(true) => {
                        let since = *hidden_since.get_or_insert_with(Instant::now);
                        if since.elapsed() >= Duration::from_secs(90) {
                            let _ = mini.close();
                            hidden_since = None;
                        }
                    }
                    _ => hidden_since = None,
                }
            }
        });
    if let Err(error) = spawned {
        eprintln!("MFLAC: idle window reaper unavailable: {error}");
    }
}

#[tauri::command]
fn media_update(
    bridge: State<'_, MediaBridge>,
    title: String,
    artist: String,
    album: String,
    playing: bool,
    has_track: bool,
    position: f64,
    duration: f64,
) -> Result<(), String> {
    if let Some(sender) = bridge.sender.lock().map_err(|e| e.to_string())?.as_ref() {
        let _ = sender.send(MediaMessage::Update {
            title,
            artist,
            album,
            playing,
            has_track,
            position,
            duration,
        });
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tune_process_for_background_audio();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AudioEngine::new())
        .manage(MediaBridge {
            sender: std::sync::Mutex::new(None),
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    if let Some(engine) = window.try_state::<AudioEngine>() {
                        if let Err(error) = engine.unit_command(|reply| AudioCommand::Stop(reply)) {
                            eprintln!("MFLAC shutdown: audio stop reported: {error}");
                        }
                    }
                    if let Some(mini) = window.app_handle().get_webview_window("mini") {
                        let _ = mini.close();
                    }
                    if let Some(lyrics) = window.app_handle().get_webview_window("lyrics") {
                        let _ = lyrics.close();
                    }
                    window.app_handle().exit(0);
                }
            }
        })
        .setup(|app| {
            let connection = open_database(app.handle()).map_err(std::io::Error::other)?;
            let mut statement = connection.prepare("SELECT path FROM library_roots")?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
            let roots = rows.collect::<Result<Vec<_>, _>>()?;
            drop(statement);
            for root in roots {
                if Path::new(&root).is_dir() {
                    app.asset_protocol_scope().allow_directory(root, true)?;
                }
            }
            let mut statement = connection.prepare("SELECT path FROM tracks")?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
            let paths = rows.collect::<Result<Vec<_>, _>>()?;
            drop(statement);
            for path in paths {
                if Path::new(&path).is_file() {
                    app.asset_protocol_scope().allow_file(path)?;
                }
            }
            start_idle_window_reaper(app.handle());
            // Windows media keys / touchpad play-pause gesture (system media transport controls).
            if let Some(bridge) = app.try_state::<MediaBridge>() {
                start_media_controls(app.handle(), &bridge);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            set_follow_output_device,
            set_webview_memory_mode,
            media_update,
            get_library,
            get_track_art,
            scan_music_folder,
            rescan_library,
            get_library_roots,
            remove_library_root,
            restore_backup,
            save_track_lyrics,
            update_track_metadata,
            toggle_favorite,
            record_play,
            remove_library_track,
            clear_library,
            create_playlist,
            list_playlists,
            add_to_playlist,
            delete_playlist,
            get_playlist_tracks,
            set_app_state,
            get_app_state,
            audio_play,
            audio_pause,
            audio_resume,
            audio_stop,
            audio_seek,
            audio_set_volume,
            audio_set_speed,
            audio_status,
            set_mini_player_visible,
            set_lyrics_window_visible,
            add_many_to_playlist,
            set_many_favorites,
            remove_library_tracks
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
