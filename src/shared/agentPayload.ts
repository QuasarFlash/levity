// Dedupliziert AgentDefinition.markdown bei der Übertragung an Webviews (einmal je typeName statt je Knoten).
import type { AgentDefinition, AgentNode } from "./protocol";

export function packAgentPayload(nodes: AgentNode[]): { nodes: AgentNode[]; definitions: Record<string, AgentDefinition> } {
  const definitions: Record<string, AgentDefinition> = {};
  const packed = nodes.map((n) => {
    if (!n.definition) return n;
    if (!definitions[n.typeName]) definitions[n.typeName] = n.definition;
    const { definition: _def, ...rest } = n;
    return rest;
  });
  return { nodes: packed, definitions };
}

export function unpackAgentPayload(nodes: AgentNode[], definitions?: Record<string, AgentDefinition>): AgentNode[] {
  if (!definitions) return nodes;
  return nodes.map((n) => (n.definition || !definitions[n.typeName] ? n : { ...n, definition: definitions[n.typeName] }));
}
