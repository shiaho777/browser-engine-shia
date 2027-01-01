const rendererVariables = [
  "PATH", "SystemRoot", "WINDIR", "HOME", "USERPROFILE", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "TMPDIR", "TEMP", "TMP", "FONTCONFIG_FILE", "FONTCONFIG_PATH",
  "BROWSER_ENGINE_WEBGL_BACKEND", "BROWSER_ENGINE_USE_CURL", "BROWSER_ENGINE_HTTP2_PUSH",
  "SHIA_NATIVE_JOURNEY", "SHIA_RENDER_TRACE", "SHIA_MEMORY_TRACE", "SHIA_NETWORK_ERRORS", "SHIA_NETWORK_WIRE_TRACE",
  "SHIA_PROMISE_TRACE", "SHIA_TASK_TRACE_DETAILS", "SHIA_TASK_TRACE_SOURCE", "ENGINE_PROFILE",
];

export function rendererEnvironment(scratch?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of rendererVariables) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (scratch !== undefined) env["TMPDIR"] = env["TEMP"] = env["TMP"] = scratch;
  return env;
}
