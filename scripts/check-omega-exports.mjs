// Step 0 probe: confirm the Omega APIs Night Crew relies on exist in the installed packages.
const wanted = {
  "@future-agi/omega-core": [
    "agent",
    "tool",
    "createOmega",
    "defineWorkflow",
    "inputStep",
    "toolStep",
    "agentStep",
    "outputStep",
    "AgentWorkflowRunner",
    "OmegaRuntime",
    "ToolRegistry",
    "ProviderRegistry",
    "OMEGA_HANDOFF_TOOL_NAME",
    "runDueOmegaDurableTaskSchedules",
    "FileMemoryStore",
    "createMemoryRecord",
  ],
  "@future-agi/omega-sdk": ["defineHarness", "agent", "tool", "runAgent", "createOmega"],
  "@future-agi/omega-memory": ["FileMemoryStore", "createMemoryRecord", "InMemoryMemoryStore"],
};

let missing = 0;
for (const [pkg, names] of Object.entries(wanted)) {
  const mod = await import(pkg);
  const keys = Object.keys(mod);
  console.log(`${pkg}: ${keys.length} exports`);
  for (const name of names) {
    const ok = name in mod;
    if (!ok) missing += 1;
    console.log(`  ${ok ? "ok     " : "MISSING"} ${name}${ok ? ` (${typeof mod[name]})` : ""}`);
  }
  const related = keys.filter((k) => /durable|schedul|checkpoint|handoff|provider|anthropic|openai/i.test(k));
  console.log(`  related: ${related.slice(0, 60).join(", ")}`);
}
process.exitCode = missing ? 1 : 0;
