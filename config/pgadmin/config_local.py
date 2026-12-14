
import os

SERVER_MODE = True

PZ_PGADMIN_LISTEN_ADDRESS = "0.0.0.0"
PZ_PGADMIN_LISTEN_PORT = 5050
DEFAULT_SERVER = PZ_PGADMIN_LISTEN_ADDRESS
DEFAULT_SERVER_PORT = PZ_PGADMIN_LISTEN_PORT

PZ_PGADMIN_TLS_ENABLED = True
PZ_PGADMIN_TLS_CERT = "/etc/pretzel/cert/server.crt"
PZ_PGADMIN_TLS_KEY = "/etc/pretzel/cert/server.key"

SESSION_COOKIE_SECURE = True

DATA_DIR = "/var/lib/pretzel/pgadmin"
LOG_FILE = "/var/log/pretzel/pgadmin.log"
SQLITE_PATH = os.path.join(DATA_DIR, "pgadmin4.db")
SESSION_DB_PATH = os.path.join(DATA_DIR, "sessions")
STORAGE_DIR = os.path.join(DATA_DIR, "storage")
AZURE_CREDENTIAL_CACHE_DIR = os.path.join(DATA_DIR, "azurecredentialcache")
KERBEROS_CCACHE_DIR = os.path.join(DATA_DIR, "kerberos")
