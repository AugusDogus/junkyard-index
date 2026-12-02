"""Pass only the project bindings needed by the selected operator reader."""
import os
from pathlib import Path
import sys

bun, reader, *args = sys.argv[1:]
required = {"ledger.js": ("TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"),
            "receipts.js": ("BLOB_READ_WRITE_TOKEN",)}[Path(reader).name]
os.execve(bun, [bun, reader, *args], {key: os.environ[key] for key in required})
