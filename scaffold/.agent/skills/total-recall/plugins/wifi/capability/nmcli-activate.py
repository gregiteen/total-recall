"""Pass a personal Wi-Fi secret to NetworkManager through an anonymous pipe."""
import re
import subprocess
import sys

def main():
    if len(sys.argv) != 3:
        return 2
    uuid, interface = sys.argv[1:]
    if not re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", uuid):
        return 2
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}", interface):
        return 2
    secret = sys.stdin.buffer.read(1025)
    if not secret or len(secret) > 1024 or any(c in secret for c in (b"\n", b"\r", b"\x00")):
        return 2
    try:
        result = subprocess.run(
            ["nmcli", "--wait", "15", "connection", "up", "uuid", uuid, "ifname", interface,
             "passwd-file", "/dev/stdin"],
            input=b"802-11-wireless-security.psk:" + secret + b"\n",
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20,
            check=False,
        )
        return result.returncode
    except (OSError, subprocess.TimeoutExpired):
        return 1

if __name__ == "__main__":
    sys.exit(main())
