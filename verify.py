"""Run both maps with an external PAK in isolated Firefox sessions."""
import argparse
import os
from pathlib import Path
from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("pak", type=Path)
args = parser.parse_args()
launcher = Path(__file__).resolve().parent / "FS32 Quake.html"
with sync_playwright() as p:
    cached = sorted((Path(os.environ.get("LOCALAPPDATA", ".")) / "ms-playwright").glob("firefox-*/firefox/firefox.exe"))
    browser = p.firefox.launch(executable_path=cached[-1] if cached else None)
    for level in ("start", "e1m1"):
        page = browser.new_page()

        page.on("pageerror", lambda err: print("ERROR", err))
        page.goto(launcher.as_uri())
        page.locator("input").set_input_files(args.pak.resolve())
        page.locator("select").select_option(level)
        page.get_by_role("button", name="Play").click()
        page.wait_for_function("quakeStats.frames > 90", timeout=45000)
        count = page.evaluate("new Set(device.indices[device.frontBank]).size")
        assert count > 20, count
        page.wait_for_function("(world) => quakeStats.world === world", arg="maps/" + level + ".bsp")
        before = page.evaluate("quakeStats.position")
        page.keyboard.down("w")
        page.wait_for_timeout(600)
        page.keyboard.up("w")
        after = page.evaluate("quakeStats.position")
        assert sum((b-a)**2 for a,b in zip(before,after)) > 100, (before,after)
        def yaw_change(key):
            before = page.evaluate("quakeStats.yaw")
            page.keyboard.down(key)
            page.wait_for_timeout(200)
            page.keyboard.up(key)
            after = page.evaluate("quakeStats.yaw")
            return (after-before+180) % 360 - 180
        left, right = yaw_change("q"), yaw_change("r")
        assert left > 5 and right < -5, (left, right)
        shells = page.evaluate("quakeStats.ammo")
        page.keyboard.press("e")
        page.wait_for_timeout(120)
        assert page.evaluate("quakeStats.ammo") == shells
        page.keyboard.down("Control")
        page.wait_for_function("(shells) => quakeStats.ammo < shells", arg=shells, timeout=3000)
        page.keyboard.up("Control")
        page.wait_for_timeout(600)
        shells = page.evaluate("quakeStats.ammo")
        page.locator('#input').click()
        page.wait_for_function("(shells) => quakeStats.ammo < shells", arg=shells, timeout=3000)
        page.wait_for_timeout(600)
        shells = page.evaluate("quakeStats.ammo")
        before = page.evaluate("quakeStats.position")
        page.mouse.down(button='right')
        page.wait_for_timeout(450)
        page.mouse.up(button='right')
        after = page.evaluate("quakeStats.position")
        assert sum((b-a)**2 for a,b in zip(before,after)) > 25, (before,after)
        assert page.evaluate("quakeStats.ammo") == shells
        page.wait_for_function("document.pointerLockElement?.id === 'input'", timeout=3000)
        yaw, pitch = page.evaluate("[quakeStats.yaw, quakeStats.pitch]")
        page.mouse.move(450, 400, steps=4)
        page.mouse.move(505, 430, steps=4)
        page.wait_for_function(
            """([yaw, pitch]) =>
                Math.abs((quakeStats.yaw - yaw + 540) % 360 - 180) > 1 &&
                Math.abs(quakeStats.pitch - pitch) > 1""",
            arg=[yaw, pitch], timeout=3000,
        )
        page.evaluate("""() => {
          window.testPad = {id: 'test pad', index: 0, connected: true, mapping: 'standard',
            axes: [0, 0, 0, 0],
            buttons: Array.from({length: 17}, () => ({pressed: false, value: 0}))};
          navigator.getGamepads = () => [window.testPad];
        }""")
        page.wait_for_timeout(100)
        before = page.evaluate("quakeStats.position")
        yaw = page.evaluate("quakeStats.yaw")
        page.evaluate("testPad.axes = [0, -.85, .6, 0]")
        page.wait_for_function(
            "([start,yaw]) => Math.hypot(...quakeStats.position.map((v,i)=>v-start[i])) > 8 && Math.abs(quakeStats.yaw-yaw) > 3",
            arg=[before,yaw], timeout=3000,
        )
        page.evaluate("testPad.axes.fill(0)")
        shells = page.evaluate("quakeStats.ammo")
        page.evaluate("testPad.buttons[7].pressed = true")
        page.wait_for_function("shells => quakeStats.ammo < shells", arg=shells, timeout=3000)
        page.evaluate("testPad.buttons[7].pressed = false; testPad.buttons[8].pressed = true")
        page.wait_for_function("quakeStats.scoresVisible", timeout=3000)
        page.evaluate("testPad.buttons[8].pressed = false; testPad.buttons[9].pressed = true")
        page.wait_for_function("!quakeStats.scoresVisible && !Module._fs32_pad_mode()", timeout=3000)
        page.evaluate("testPad.buttons[9].pressed = false; testPad.buttons[1].pressed = true")
        page.wait_for_function("Module._fs32_pad_mode()", timeout=3000)
        print("shells", shells, page.evaluate("quakeStats.ammo"))
        print(before, after, level, "palette entries", count, "frames", page.evaluate("quakeStats.frames"))
        page.evaluate("document.exitPointerLock()")
        page.wait_for_function("!document.pointerLockElement", timeout=3000)
        page.close()
    browser.close()
