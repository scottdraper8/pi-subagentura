// Normal tests must not inherit opt-in external routing, a live Rex or kitty
// context, or real credentials. kitty markers would otherwise let a test reach
// the developer's running kitty instance through its remote-control socket.
// Tests of the integration explicitly set their own fake configuration.
for (const key of Object.keys(process.env)) {
  if (
    key === "TYPESAFE_API_KEY" ||
    key === "OPENROUTER_API_KEY" ||
    key.startsWith("PI_ORCHESTRATOR_ROUTER") ||
    key === "REX_SESSION" ||
    key === "REX_BLOCK" ||
    key === "REX_SERVER" ||
    key.startsWith("KITTY_") ||
    (key === "TERM_PROGRAM" &&
      process.env.TERM_PROGRAM?.trim().toLowerCase() === "rex")
  ) {
    delete process.env[key];
  }
}
