# MDreader

A local Markdown reader. Open files or a folder, keep them in a playlist, and read them in a column that stays a comfortable width instead of filling the window.

Documents stay on your machine. The page asks for permission to read the files you choose, and nothing you open is sent anywhere.

![MDreader in the light theme. The list is on the left, and the column holds prose, a table, a short fenced line, and a diagram.](docs/screenshot-light.png)

![Two documents open side by side. The left column is a walk and a table, the right is a note and a diagram, and each column has its own title.](docs/screenshot-beside.png)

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

- **Open files**, **Open folder**, and drag-and-drop append Markdown files (`.md`, `.markdown`) to the list. The same file may appear more than once. A folder becomes a drawer: its name is the folder, and the files sit inside. Click the folder row to collapse it. A folder can be added to the current tab or opened in a new one.
- Each tab is its own playlist. The list you already had opens as the first tab, named from the first document. Ctrl+T opens a tab, Ctrl+W closes it, and Ctrl+Tab cycles. Favorites are shared across tabs.
- Previous and Next sit in the title bar, then Close beside, then the list button at the right of those controls, with a gap before the window buttons. Previous and Next follow the active column. The chevron next to the new-tab button opens the same list actions without opening the list: open files, open a folder, copy, clear, theme, font, and language. Theme, font, and language open to the side. Themes are Light, Sepia, Gray, Dimmed, and Dark.
- Right-click the page for show or hide the list, then Previous and Next on one row. Those follow the column under the pointer: that column is focused first, then its document changes.
- The column title appears when the pointer is near the top, and fades after the pointer moves down. While the pointer is in that same band, the wheel moves sideways across columns.
- Ctrl+click a row, or right-click it and choose Open beside, to read another document next to the current one. Right-click a folder and choose Open folder beside to open that folder's files as columns. Close beside, in the list and on the title bar, closes every column and leaves one empty page. The files stay in the list. A click in the list fills the empty column that is on screen.
- Drag a row to reorder it. Star a file to keep it in Favorites. Clearing the list does not remove favorites. **Copy**, next to Clear, puts every document in the list on the clipboard, with the file name above each one.
- Drag the column title to move the column. Drag either edge to change its width. One document uses the same column layout as several, with only one column showing. Double-click the title for immersion: the column stays where it was, the other columns and the list hide, and the title keeps a theme-colored border while it is showing. The title still fades with the pointer. Right-click the title for Immersion first, then center and default width. Home does that reset as well.
- An arrow at the top left of the list, level with the column titles, folds the list away. While it is folded, an arrow pointing left appears at the top right of the page when the pointer is in the sideways-scroll band, and opens the list again. The open and font settings fold from the arrow at the top right of the list. The list can sit on the left or the right. Layout and the reading font are remembered. Buttons and list names do not drag.
- Choose a reading font from the list: Pretendard, Gowun Dodum, Gowun Batang, or IBM Plex Sans KR.
- The interface is English by default. The language control on the font row, and Language in the chevron menu, offer English, Korean, Japanese, Simplified Chinese, Traditional Chinese, Spanish, French, German, Portuguese, and Russian. The choice is remembered.
- Alt+Up and Alt+Down move to the previous or next document.
- While the window is visible, an open file is reread after it changes on disk, and the scroll position stays. A folder you opened is checked the same way: new Markdown files are appended, and files that disappear are removed. A row you removed yourself stays removed.

Code blocks are highlighted, and a Mermaid diagram is drawn only when the document contains one. Images and links are resolved relative to the opened folder.

## License

[MIT](LICENSE)
