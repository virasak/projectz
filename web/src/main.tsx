import { render } from "@solidjs/web";
import { App } from "./App";
import "./styles/index.css";

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Root element #root not found");
}

render(() => <App />, rootEl);
