// Gives the page two desktop abilities: the native folder picker and the path of a dropped folder.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("zapiskiDesktop", {
  pickFolder: () => ipcRenderer.invoke("pick-folder"),
  pathForFile: (file) => webUtils.getPathForFile(file),
});
