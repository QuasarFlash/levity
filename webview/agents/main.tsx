import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./standalone.css";
import "./agents.css";

createRoot(document.getElementById("root")!).render(<App />);
