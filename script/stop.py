"""
script/stop.py

Script to safely shut down the running Pretzel platform (pretzel.target).
"""

import subprocess
from script.utils import run_cmd, PG_SERVICE

TARGET = "pretzel.target"

def run():
    status = subprocess.run(["systemctl", "is-active", "--quiet", TARGET], check=False)

    if status.returncode != 0:
        print("pretzel.target not running")
    else:
        run_cmd(["systemctl", "stop", TARGET])

        subprocess.run(["systemctl", "status", TARGET, "-n", "0", "--no-pager"])

    pg_active = subprocess.run(
        ["systemctl", "is-active", "--quiet", PG_SERVICE], check=False
    ).returncode == 0
    print(f"[*] {PG_SERVICE}: {'running (left up by design)' if pg_active else 'not running'}")

if __name__ == "__main__":
    run()
