import "./styles/globals.css";
import "./styles/editor-syntax.css";
import "./styles/workbench-themes.css";
import "@vscode/codicons/dist/codicon.css";
import App from "./App.svelte";
import { mount } from "svelte";
import { initPerf } from "./lib/perf/perf";

initPerf();

const app = mount(App, {
  target: document.getElementById("app")!,
});

export default app;
