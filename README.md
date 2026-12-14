# MDreader

A local Markdown reader. Open files or a folder, keep them in a playlist, and read them in a column that stays a comfortable width instead of filling the window.

Documents stay on your machine. The page asks the browser for permission to read the files you choose, and the small local server never sees those paths.

![MDreader, with the playlist on the left and a reading column](docs/screenshot.png)

## Download

On Windows, download [MDreader.exe](https://github.com/dnrjke/MDreader/releases/latest) and double-click it. It opens its own reading window. Node.js is not required. The [WebView2 runtime](https://developer.microsoft.com/microsoft-edge/webview2/) is included with current Windows 10 and 11. Closing the window quits MDreader.

Windows SmartScreen may warn the first time, because the download is not code-signed.

## Requirements

- The WebView2 runtime, for the downloadable app. Running from source still uses Microsoft Edge or Chrome.
- [Node.js](https://nodejs.org/), only to run from source
- [Rust](https://rustup.rs/), only to build `MDreader.exe`

## Run from source

On Windows, double-click `start.vbs` to run from source. It installs dependencies when needed, builds once, serves the app at `http://localhost:4731/`, and opens an Edge or Chrome window without the address bar. Leave that console open while you read. Closing it stops the server. If the server is already running, the script only opens the window. The downloadable `MDreader.exe` is separate: it keeps its own window and its own reading profile.

`start.vbs` keeps the project path as Unicode, so the folder may contain spaces, `&`, apostrophes, and characters outside the Windows ANSI code page. `start.bat` starts the same script when Windows can launch a batch file from that folder.

From a terminal:

```bash
npm install
npm run dev
```

`npm start` serves the production build in a normal browser tab.

To build the downloadable app, run `powershell -NoProfile -ExecutionPolicy Bypass -File build-release.ps1`. The executable is written to `release\MDreader.exe`.

## Use

- **File open**, **folder open**, and drag-and-drop append Markdown files (`.md`, `.markdown`) to the list. The same file may appear more than once.
- Each tab is its own playlist. The list you already had opens as the first tab. Ctrl+T opens a tab, Ctrl+W closes it, and Ctrl+Tab cycles. Favorites are shared. A folder can be added to the current tab or opened in a new one.
- Drag a row to reorder it. Star a file to keep it in Favorites. Clearing the list does not remove favorites.
- Drag the pill on the column to move it. Drag either edge to change its width. Double-click the pill, or press Home, to center the column and restore the default width. The list can sit on the left or the right. Layout and the reading font are remembered.
- Choose a reading font from the list: Pretendard, Gowun Dodum, Gowun Batang, or IBM Plex Sans KR.
- The interface is English by default. **EN** on the font row switches it to Korean, and the choice is remembered.
- Previous and next sit at the top-right of the page. Alt+Up and Alt+Down do the same.
- **Copy**, next to Clear, puts every document in the list on the clipboard, with the file name above each one.
- While the window is visible, an open file is reread after it changes on disk, and your scroll position stays. A folder you opened is checked the same way: new Markdown files are appended, and files that disappear are removed. A row you removed yourself stays removed.

Code blocks are highlighted, and a Mermaid diagram is drawn only when the document contains one. Images and links are resolved relative to the opened folder.

## License

[MIT](LICENSE)
