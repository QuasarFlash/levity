// Eigenständiger Tab-Wrapper für die Agenten-Karte (falls per "Daneben andocken" geöffnet).
import { useEffect, useState } from "react";
import type { AgentMapToHost, AgentNode, AgentSupport, HostToAgentMap } from "../../src/shared/protocol";
import { unpackAgentPayload } from "../../src/shared/agentPayload";
import { setWorkspaceRoot } from "../shared/paths";
import { onHostMessage, post } from "../shared/vscode";
import { setLocale } from "../shared/i18n";
import { AgentMapView } from "./AgentMapView";

const send = (m: AgentMapToHost) => post(m);

export function App() {
  const [nodes, setNodes] = useState<AgentNode[]>([]);
  const [title, setTitle] = useState("");
  const [support, setSupport] = useState<AgentSupport | null>(null);

  useEffect(() => {
    const off = onHostMessage<HostToAgentMap>((m) => {
      if (m.type === "init") { setLocale(m.locale); setTitle(m.title); setWorkspaceRoot(m.workspace); }
      if (m.type === "agents") { setNodes(unpackAgentPayload(m.nodes, m.definitions)); setTitle(m.title); }
      if (m.type === "agentSupport") setSupport(m.support);
    });
    send({ type: "ready" });
    return off;
  }, []);

  return (
    <AgentMapView
      nodes={nodes}
      title={title}
      support={support}
      defaultFilter="active"
      onDockBeside={() => send({ type: "dockBeside" })}
      onOpenDefinition={(path) => send({ type: "openDefinition", path })}
      onOpenFile={(path, line) => send({ type: "openFile", path, line })}
      onRestart={(agentId, model) => send({ type: "restartSubagent", agentId, model })}
    />
  );
}
