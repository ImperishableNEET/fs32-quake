"""Package the engine and FS32 display as a local HTML launcher."""
from base64 import b64encode
from pathlib import Path
from html import escape

HERE = Path(__file__).resolve().parent


def portable():
    page = (HERE / "index.html").read_text(encoding="utf-8")
    device = (HERE / "devices.js").read_text(encoding="utf-8")
    player = (HERE / "player.js").read_text(encoding="utf-8")
    engine = b64encode((HERE / "quake.js").read_bytes()).decode("ascii")
    wasm = b64encode((HERE / "quake.wasm").read_bytes()).decode("ascii")
    player = player.replace("canvas: inputSurface,", f'wasmBinary: Uint8Array.from(atob("{wasm}"), c => c.charCodeAt(0)),\n      canvas: inputSurface,')
    player = player.replace("'quake.js'", f"'data:text/javascript;base64,{engine}'")
    page = page.replace('<script src="devices.js"></script>', f"<script>{device}</script>")
    page = page.replace('<script src="player.js"></script>', f"<script>{player}</script>")
    license_files = [HERE / "COPYING.txt", HERE / "LICENSE-FS32", *sorted((HERE / "notices").glob("*.txt"))]
    notices = "\n\n".join(path.name + "\n" + path.read_text(encoding="utf-8") for path in license_files)
    page = page.replace("</body>", f"<details id='license-notices'><summary>License notices</summary><pre style='white-space:pre-wrap'>{escape(notices)}</pre></details></body>")
    output = HERE / "FS32 Quake.html"
    output.write_text(page, encoding="utf-8")
    return output


if __name__ == "__main__":
    print(portable())
