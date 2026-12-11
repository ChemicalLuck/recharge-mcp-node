// Connects the view to the host and renders each tool result via render(data),
// which every view defines. Outside a host (tests) it exposes render on window.
function applyContext(ctx) {
  if (!ctx) return;
  try {
    if (ctx.theme) {
      document.documentElement.dataset.theme = ctx.theme;
      applyDocumentTheme(ctx.theme);
    }
    if (ctx.styles && ctx.styles.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx.styles && ctx.styles.css && ctx.styles.css.fonts) applyHostFonts(ctx.styles.css.fonts);
    if (ctx.locale) hostLocale = ctx.locale;
    if (ctx.timeZone) hostTimeZone = ctx.timeZone;
  } catch (err) {
    console.error("applyContext failed", err);
  }
}

function extractData(result) {
  if (result.structuredContent) return result.structuredContent;
  const text = (result.content ?? []).find((c) => c.type === "text");
  if (!text) return {};
  try {
    return JSON.parse(text.text);
  } catch {
    return { error: text.text };
  }
}

function safeRender(data) {
  try {
    if (data && data.error) return renderError(data.error);
    render(data);
  } catch (err) {
    console.error(err);
    renderError(`This widget could not render the result: ${err.message}`);
  }
}

function boot() {
  app = new App({ name: "recharge-mcp-node", version: "1.1.3" });
  app.ontoolinput = (params) => {
    lastArgs = (params && params.arguments) || {};
  };
  app.ontoolresult = (result) => {
    if (result.isError) {
      renderError((result.content ?? []).map((c) => c.text).join("\n") || "The tool returned an error.");
      return;
    }
    safeRender(extractData(result));
  };
  app.onhostcontextchanged = (ctx) => applyContext(ctx);
  app
    .connect()
    .then(() => {
      applyContext(app.getHostContext());
      if (typeof app.setupSizeChangedNotifications === "function") app.setupSizeChangedNotifications();
    })
    .catch((err) => {
      console.error("MCP Apps connect failed", err);
    });
}

window.__rechargeView = {
  render: safeRender,
  setArgs: (args) => {
    lastArgs = args || {};
  },
};

if (window.parent && window.parent !== window) boot();
