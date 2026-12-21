# SQLite amalgamation

- Version: 3.49.1 (`sqlite-amalgamation-3490100`)
- Source: https://www.sqlite.org/2025/sqlite-amalgamation-3490100.zip
- License: public domain (https://www.sqlite.org/copyright.html)

Compiled statically into `gitcore.exe` and `GitNative.exe` (`gmsqlite` CMake target) with:

- `SQLITE_THREADSAFE=1`
- `SQLITE_OMIT_LOAD_EXTENSION`
- `SQLITE_DQS=0`
- `SQLITE_ENABLE_FTS5`
- `SQLITE_DEFAULT_WAL_SYNCHRONOUS=1`

The database lives at `<dataDir>/gitmanager.db` (WAL mode). Only index/metadata and
lifecycle state are stored there; task transcripts, evidence Markdown and media stay
on the filesystem.
