import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

declare class URL {
  constructor(input: string, base?: string);
  static parse(input: string): URL | null;
  protocol: string;
  username: string;
  password: string;
  pathname: string;
  search: string;
  hash: string;
  origin: string;
  toString(): string;
}

declare class URLSearchParams {
  constructor(init?: Record<string, string>);
  toString(): string;
}

const SECRET_KEY = "litellm-api-key";
const REFRESH_SECONDS = 30;
function formatUsd(value: number): string {
  return "$" + (Math.round(value * 100) / 100).toFixed(2);
}

type KeyInfo = { info?: { user_id?: unknown } };
type Activity = { metadata?: { total_spend?: unknown } };
type SpendState = {
  month: string;
  total: number;
  updatedAt: number;
  error?: string;
};

function origin(value: string): string {
  const url = URL.parse(value.trim());
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("Inserisci un’origine HTTPS senza percorsi o credenziali");
  }
  return url.origin;
}

function responseJson<T>(response: {
  ok: boolean;
  status: number;
  error?: string;
  json?: unknown;
  text?: string;
}): T {
  if (!response.ok) {
    if (response.status === 401) throw new Error("credenziale non autorizzata (401)");
    if (response.status === 403) throw new Error("permessi insufficienti (403)");
    throw new Error(response.error || `gateway HTTP ${response.status}`);
  }
  if (response.json !== undefined) return response.json as T;
  if (typeof response.text === "string") {
    try {
      return JSON.parse(response.text) as T;
    } catch {
      throw new Error("risposta JSON non valida dal gateway");
    }
  }
  throw new Error("risposta vuota dal gateway");
}

export default plugin.defineWindow((ctx) => {
  const Http = ctx.GetService("Http");
  const Secrets = ctx.GetService("Secrets");
  const Store = ctx.GetService("Store");
  const Toast = ctx.GetService("Toast");
  const Layout = ctx.GetService("Layout");
  const originStore = Store.Value("gateway-origin", "");
  const connectionStore = Store.Memory("connection-state", {
    configured: false,
    busy: false,
    state: undefined as SpendState | undefined,
    message: "In attesa di configurazione",
    revision: 0,
  });
  const urlEditor = ctx.CreateEditor(originStore.Get());
  const keyEditor = ctx.CreateEditor("");
  const changed = ctx.CreateSignal();

  async function request<T>(base: string, path: string, key: string): Promise<T> {
    const response = await Http.FetchAsync({
      url: new URL(path, base).toString(),
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      timeout: 15,
      responseType: "text",
    });
    return responseJson<T>(response);
  }

  async function refresh() {
    if (connectionStore.Get().busy) return;
    const base = originStore.Get();
    let key: string | null;
    try {
      key = await Secrets.GetAsync(SECRET_KEY);
    } catch {
      key = null;
    }
    if (!base || !key) {
      connectionStore.Set({
        configured: false,
        busy: false,
        state: undefined,
        message: "Configura l’origine e la chiave LiteLLM qui sotto.",
        revision: connectionStore.Get().revision + 1,
      });
      changed.Fire();
      return;
    }
    connectionStore.Set({
      ...connectionStore.Get(),
      configured: true,
      busy: true,
      message: "Aggiornamento…",
    });
    changed.Fire();
    try {
      const today = new Date().toISOString().slice(0, 10);
      const month = today.slice(0, 7);
      const identity = await request<KeyInfo>(base, "/key/info", key);
      const userId = identity?.info?.user_id;
      if (typeof userId !== "string" || !userId.trim()) {
        throw new Error("la chiave non identifica un utente");
      }
      const query = new URLSearchParams({
        user_id: userId,
        start_date: `${month}-01`,
        end_date: today,
      });
      const activity = await request<Activity>(
        base,
        `/user/daily/activity/aggregated?${query}`,
        key,
      );
      const total = activity?.metadata?.total_spend;
      if (typeof total !== "number" || !Number.isFinite(total)) {
        throw new Error("totale utente assente nella risposta");
      }
      connectionStore.Set({
        configured: true,
        busy: false,
        state: { month, total, updatedAt: Date.now() },
        message: "",
        revision: connectionStore.Get().revision + 1,
      });
    } catch (error) {
      const previous = connectionStore.Get();
      const message = error instanceof Error ? error.message : "aggiornamento non riuscito";
      connectionStore.Set({
        ...previous,
        busy: false,
        message,
        state: previous.state ? { ...previous.state, error: message } : undefined,
        revision: previous.revision + 1,
      });
      Toast.Error("Spesa LiteLLM non disponibile", message);
    }
    changed.Fire();
  }

  async function saveCredentials() {
    let base: string;
    try {
      base = origin(urlEditor.Text());
    } catch (error) {
      Toast.Error(
        "URL LiteLLM non valido",
        error instanceof Error ? error.message : "Controlla l’origine HTTPS",
      );
      return;
    }
    const key = keyEditor.Text().trim();
    if (!/^[!-~]+$/.test(key)) {
      Toast.Error("Chiave LiteLLM mancante", "Incolla una chiave API valida nel campo protetto.");
      return;
    }
    if (!Secrets.Available()) {
      Toast.Error(
        "Portachiavi di sistema non disponibile",
        "OpenCode non può salvare la chiave in modo sicuro su questo sistema.",
      );
      return;
    }
    const saved = await Secrets.SetAsync(SECRET_KEY, key);
    if (!saved) {
      Toast.Error(
        "Impossibile salvare la chiave",
        "Il portachiavi di sistema ha rifiutato la credenziale.",
      );
      return;
    }
    originStore.Set(base);
    keyEditor.SetText("");
    connectionStore.Set({
      ...connectionStore.Get(),
      configured: true,
      revision: connectionStore.Get().revision + 1,
    });
    changed.Fire();
    Toast.Success(
      "Credenziali LiteLLM salvate",
      "La chiave è custodita nel portachiavi del sistema.",
    );
    await refresh();
  }

  async function forgetCredentials() {
    await Secrets.DeleteAsync(SECRET_KEY);
    originStore.Set("");
    urlEditor.SetText("");
    keyEditor.SetText("");
    connectionStore.Set({
      configured: false,
      busy: false,
      state: undefined,
      message: "Configura l’origine e la chiave LiteLLM qui sotto.",
      revision: connectionStore.Get().revision + 1,
    });
    changed.Fire();
    Toast.Success("Credenziali LiteLLM rimosse");
  }

  ctx.AddCommand({
    id: "open",
    title: "LiteLLM: Apri spesa mensile",
    description: "Mostra la spesa mensile utente LiteLLM",
    group: "LiteLLM",
    slash: { name: "litellm-spend" },
    bind: "mod+shift+l",
    run: () => Layout.OpenSettings("spend"),
  });

  ctx.AddCommand({
    id: "refresh",
    title: "LiteLLM: Aggiorna spesa",
    group: "LiteLLM",
    run: () => refresh(),
  });

  ctx.AddTitlebarItem({
    id: "open-spend",
    alwaysInTitlebar: true,
    show: () => ({
      label: "LiteLLM",
      icon: "window-analytics",
      title: "Apri la spesa mensile LiteLLM",
    }),
    run: () => Layout.OpenSettings("spend"),
  });

  ctx.AddSettingsPage({
    id: "spend",
    title: "LiteLLM Monthly Spend",
    description: "Spesa mensile utente e credenziali gateway",
    icon: "window-analytics",
    render: (view) => {
      const snapshot = connectionStore.Get();
      const version = `${snapshot.revision}:${originStore.Version()}:${urlEditor.Version()}:${keyEditor.Version()}:${changed.Version()}`;
      return view.Memo("litellm-spend-settings", version, () => {
        const current = connectionStore.Get();
        const state = current.state;
        return ui.col({ w: "full", gap: 12, pad: 16 }, [
          ui.text("Spesa LiteLLM · mese corrente (UTC)", { size: 13, color: "text-weak" }),
          state
            ? ui.metric({
                value: state.total,
                text: formatUsd(state.total),
                size: 28,
                weight: "semibold",
                color: "text-strong",
              })
            : ui.text(current.message || "Nessun dato disponibile", {
                size: 16,
                color: "text-weak",
              }),
          ...(state?.error
            ? [ui.text(`Ultimo refresh non riuscito: ${state.error}`, { color: "status-warning" })]
            : []),
          ui.row({ gap: 8, wrap: true }, [
            ui.button({
              text: current.busy ? "Aggiornamento…" : "Aggiorna",
              icon: "refresh",
              loading: current.busy,
              onPress: view.Handler(() => void refresh()),
            }),
            ui.button({
              text: "Salva credenziali",
              variant: "primary",
              onPress: view.Handler(() => void saveCredentials()),
            }),
            ui.button({
              text: "Dimentica",
              variant: "ghost",
              onPress: view.Handler(() => void forgetCredentials()),
            }),
          ]),
          ui.divider({ my: 8 }),
          ui.text("Gateway LiteLLM", { size: 12, color: "text-weak" }),
          ui.field({ editor: urlEditor, placeholder: "https://litellm.example.com", mono: true }),
          ui.text("Chiave API (salvata nel portachiavi del sistema)", {
            size: 12,
            color: "text-weak",
          }),
          ui.field({
            editor: keyEditor,
            placeholder: "Incolla la chiave LiteLLM",
            secure: true,
            mono: true,
          }),
          ui.text(
            "La chiave è custodita nel portachiavi del sistema. Sono richiesti gli endpoint /key/info e /user/daily/activity/aggregated.",
            { size: 12, color: "text-weaker" },
          ),
          ...(current.message
            ? [ui.text(current.message, { size: 12, color: "status-warning" })]
            : []),
        ]);
      });
    },
  });

  ctx.AddSlot({
    id: "monthly-spend-in-chat",
    at: "composer.before",
    render: (view, props) => {
      if (!props.sessionId) return null;
      const snapshot = connectionStore.Get();
      const version = `${snapshot.revision}:${changed.Version()}`;
      return view.Memo("monthly-spend-in-chat", version, () => {
        const current = connectionStore.Get();
        const label = current.state
          ? "Spesa LiteLLM questo mese: " + formatUsd(current.state.total)
          : current.message || "Spesa LiteLLM non disponibile";
        return ui.row({ w: "full", gap: 8, align: "center", px: 8, py: 4 }, [
          ui.text(label, {
            size: 12,
            color: current.state ? "text-weak" : "status-warning",
            shrink: true,
          }),
          ui.iconButton({
            icon: "refresh",
            label: "Aggiorna spesa mensile LiteLLM",
            disabled: current.busy,
            onPress: view.Handler(() => void refresh()),
          }),
          ...(current.configured
            ? []
            : [
                ui.iconButton({
                  icon: "settings-gear",
                  label: "Configura LiteLLM",
                  onPress: view.Handler(() => Layout.OpenSettings("spend")),
                }),
              ]),
        ]);
      });
    },
  });

  ctx.AddPanel({
    id: "main",
    title: "LiteLLM Spend",
    description: "Spesa mensile e configurazione gateway",
    icon: "window-analytics",
    wide: true,
    render: (view) => {
      const snapshot = connectionStore.Get();
      const version = `${snapshot.revision}:${originStore.Get()}:${originStore.Version()}:${urlEditor.Version()}:${keyEditor.Version()}:${changed.Version()}`;
      return view.Memo("litellm-spend", version, () => {
        const current = connectionStore.Get();
        const state = current.state;
        const body = [
          ui.text("Spesa LiteLLM · mese corrente (UTC)", { size: 13, color: "text-weak" }),
          state
            ? ui.metric({
                value: state.total,
                text: formatUsd(state.total),
                size: 28,
                weight: "semibold",
                color: "text-strong",
              })
            : ui.text(current.message || "Nessun dato disponibile", {
                size: 16,
                color: "text-weak",
              }),
          ...(state?.error
            ? [ui.text(`Ultimo refresh non riuscito: ${state.error}`, { color: "status-warning" })]
            : []),
          ...(state?.updatedAt
            ? [
                ui.text(`Aggiornato ${new Date(state.updatedAt).toISOString()}`, {
                  size: 12,
                  color: "text-weaker",
                }),
              ]
            : []),
          ui.row({ gap: 8, wrap: true }, [
            ui.button({
              text: current.busy ? "Aggiornamento…" : "Aggiorna",
              icon: "refresh",
              loading: current.busy,
              onPress: view.Handler(() => void refresh()),
            }),
            ui.button({
              text: "Salva credenziali",
              variant: "primary",
              onPress: view.Handler(() => void saveCredentials()),
            }),
            ui.button({
              text: "Dimentica",
              variant: "ghost",
              onPress: view.Handler(() => void forgetCredentials()),
            }),
          ]),
          ui.divider({ my: 8 }),
          ui.text("Gateway LiteLLM", { size: 12, color: "text-weak" }),
          ui.field({ editor: urlEditor, placeholder: "https://litellm.example.com", mono: true }),
          ui.text("Chiave API (salvata nel portachiavi del sistema)", {
            size: 12,
            color: "text-weak",
          }),
          ui.field({
            editor: keyEditor,
            placeholder: "Incolla la chiave LiteLLM",
            secure: true,
            mono: true,
          }),
          ui.text(
            "La chiave non viene mostrata né salvata nelle impostazioni di OpenCode. Richiesti accesso a /key/info e /user/daily/activity/aggregated.",
            { size: 12, color: "text-weaker" },
          ),
        ];
        return ui.col({ w: "full", gap: 12, pad: 16 }, body);
      });
    },
  });

  Secrets.GetAsync(SECRET_KEY)
    .then((key) => {
      if (key && originStore.Get()) void refresh();
      else {
        connectionStore.Set({
          configured: false,
          busy: false,
          state: undefined,
          message: "Configura l’origine e la chiave LiteLLM qui sotto.",
          revision: connectionStore.Get().revision + 1,
        });
        changed.Fire();
      }
    })
    .catch(() => {
      connectionStore.Set({
        configured: false,
        busy: false,
        state: undefined,
        message: "Il portachiavi di sistema non è disponibile. Abilita la capability secrets.",
        revision: connectionStore.Get().revision + 1,
      });
      changed.Fire();
    });

  const timer = task.spawn(async () => {
    while (true) {
      await task.wait(REFRESH_SECONDS);
      await refresh();
    }
  });
  ctx.Disposing.Connect(() => task.cancel(timer));
});
