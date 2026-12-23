# Setting up StreamGrab

Part 1 takes about two minutes and is all most people need. Part 2 is optional.

## Part 1: the extension

You need Chrome, Edge, Brave or another Chromium browser on a computer.

1. Download **`streamgrab-….zip`** from the [latest release](https://github.com/DCODE-ARMY/streamgrab/releases/latest).
2. Right-click the zip and choose **Extract All**. Put the folder somewhere it can stay, such as Documents. The browser runs the extension from this folder, so do not delete it afterwards.
3. Open your browser's extensions page by typing this in the address bar:
   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
   - Brave: `brave://extensions`
4. Turn on **Developer mode**.
5. Click **Load unpacked** and choose the `streamgrab` folder you extracted (the one with `manifest.json` in it).

   ![The extensions page with Developer mode turned on and the Load unpacked button](load-unpacked.png)

6. Click the puzzle icon in the toolbar and pin **StreamGrab**.

**Try it:** open a page with a video and press play. A number appears on the StreamGrab icon. Click the icon, then **Download**.

Your browser may say it cannot verify the extension. It says this about every extension that is not from its store.

## Part 2: the companion (optional)

The companion is a small program that runs on your PC. Add it if you want to:

- download from YouTube, TikTok, Instagram, X and other sites that `yt-dlp` supports
- save long or high-quality streams as one MP4
- resume downloads after a restart
- save to any folder without being asked each time

These steps are for Windows 10 and 11.

1. Download **`streamgrab-companion-….zip`** from the [latest release](https://github.com/DCODE-ARMY/streamgrab/releases/latest) and extract it somewhere it can stay.
2. Open the folder and double-click **`start-companion.bat`**.
   - If Windows shows a warning, click **More info**, then **Run anyway**. It warns about downloaded scripts that have no paid signature. You can open the file in Notepad to see what it does.
3. If it asks to install Python, press **Y**. The first start also downloads ffmpeg (about 90 MB), so give it a few minutes.
4. When the window says **The StreamGrab companion is running**, leave it open.
5. Click the StreamGrab icon in your browser, then **Connect**.

   ![The popup showing Companion found, with a Connect button](connect.png)

6. A small window asks whether to allow the connection. Choose **Yes**.

That's it. The popup now shows a green **Native Engine Active** box.

**Start it automatically:** in the popup, open **Settings** and turn on **Auto-Start Companion with Windows**. From the next restart it runs in the background with no window.

**Choose where videos go:** in **Settings**, set **Download Location** to **Custom Folder** and click **Choose Folder**.

### Linux and macOS

Install Python 3.11 or later and ffmpeg with your package manager, then run:

```bash
python3 -m pip install -U "yt-dlp[default]"
python3 server.py
```

The Connect window also needs Tk (`python3-tk` on Debian and Ubuntu). Without it, paste the token from `token.txt` into **Settings**. The companion is mainly tested on Windows.

## Updating

- **Extension:** extract the new zip over the old folder, then click the reload arrow on the StreamGrab card on the extensions page. Keeping the same folder keeps your settings.
- **Companion:** close its window, extract the new zip over the old folder, and start it again. Your connection, folder and history are kept.
- **yt-dlp** updates itself every time you run `start-companion.bat`.

## If something goes wrong

| Problem | What to do |
|---|---|
| **Load unpacked** says the manifest is missing | Choose the folder that has `manifest.json` directly inside it. Extracting sometimes creates a folder within a folder. |
| No video shows up | Press play and wait a second or two. If the popup is still empty, use **Capture** in the MSE box while the video plays. |
| A page opened before you installed StreamGrab finds nothing | Refresh the page once. |
| "DRM-protected" | The site encrypts its videos (Netflix, Disney+ and similar). StreamGrab cannot download them. |
| The browser asks where to save every file | Turn off "Ask where to save each file" in the browser's download settings, or use the companion. |
| The popup has no **Connect** button | Check that the companion window is open, then click the StreamGrab icon again. If it says **Native Engine Active**, you are already connected. |
| **Connect** does nothing | The question may be behind other windows. Look for it in the taskbar. |
| "The companion is missing ffmpeg" or "yt-dlp" | Check your internet connection, close the companion window and run `start-companion.bat` again. |
| "Python could not be installed automatically" | Install it from [python.org](https://www.python.org/downloads/), tick **Add python.exe to PATH**, and run `start-companion.bat` again. |
| "The companion seems to be running already" | It is already running in the background. Close the window. |
| YouTube suddenly stops working | YouTube changes often. Run `start-companion.bat` once to update `yt-dlp`. |

Still stuck? [Open an issue](https://github.com/DCODE-ARMY/streamgrab/issues) with the address of the page and the message you see. Issues are public, so leave out anything private.

## Removing it

1. If you turned on auto-start, turn it off in the popup's **Settings** first.
2. Remove StreamGrab on the extensions page.
3. Close the companion window and delete both folders. Your videos stay where they are.
