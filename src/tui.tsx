import { Plugin } from "@opencode/plugin/tui";
import { createSignal } from "solid-js";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const REFRESH_MS = 5 * 60_000;
const currency = new Intl.NumberFormat("it-IT", { style: "currency", currency: "USD" });
const price = new Intl.NumberFormat("it-IT", { maximumSignificantDigits: 4 });

type KeyInfo = { info?: { user_id?: unknown } };
type Activity = { metadata?: { total_spend?: unknown } };
type ModelGroup = {
  model_group?: unknown;
  providers?: unknown;
  input_cost_per_token?: unknown;
  output_cost_per_token?: unknown;
  cache_read_input_token_cost?: unknown;
  cache_creation_input_token_cost?: unknown;
};
type ModelInfo = { data?: unknown };
type ModelPrice = {
  name: string;
  provider?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
};

type SpendState = {
  month: string;
  total: number;
  updatedAt: number;
  error?: string;
};

type Config = { origin: string; apiKey: string };

const CONFIG_PATH = join(homedir(), ".config", "opencode-litellm-monthly-spend.json");

async function readConfig(): Promise<Config | undefined> {
  try {
    const raw = await readFile(CONFIG_PATH, "utf8");
    const value = JSON.parse(raw) as Partial<Config>;
    if (typeof value.origin !== "string" || typeof value.apiKey !== "string") return;
    return validateConfig(value.origin, value.apiKey);
  } catch {
    return;
  }
}

function validateConfig(rawOrigin: string, rawKey: string): Config {
  const url = URL.parse(rawOrigin.trim());
  const apiKey = rawKey.trim();
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("L’URL deve essere un’origine HTTPS senza percorsi o credenziali");
  }
  if (!/^[!-~]+$/.test(apiKey)) throw new Error("Chiave LiteLLM mancante o non valida");
  return { origin: url.origin, apiKey };
}

async function saveConfig(value: Config): Promise<void> {
  const directory = join(homedir(), ".config");
  const temp = `${CONFIG_PATH}.${randomUUID()}.tmp`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await chmod(temp, 0o600);
    await rename(temp, CONFIG_PATH);
    await chmod(CONFIG_PATH, 0o600);
  } finally {
    await rm(temp, { force: true });
  }
}

let storedConfig: Config | undefined;

function config(): Config {
  if (!storedConfig) throw new Error("Configura LiteLLM con /litellm-setup");
  return storedConfig;
}

async function configureFromEnvironment(): Promise<void> {
  const rawOrigin = process.env.LITELLM_URL;
  const rawKey = process.env.LITELLM_API_KEY;
  if (!rawOrigin || !rawKey) {
    throw new Error(
      "Per configurare imposta LITELLM_URL e LITELLM_API_KEY, poi esegui /litellm-setup",
    );
  }
  const next = validateConfig(rawOrigin, rawKey);
  await saveConfig(next);
  storedConfig = next;
}

async function get<T>(url: URL, apiKey: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 401) throw new Error("credenziale non autorizzata (401)");
    if (response.status === 403) throw new Error("permessi insufficienti (403)");
    throw new Error(`gateway HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseModelPrices(payload: ModelInfo): ModelPrice[] {
  if (!Array.isArray(payload?.data)) throw new Error("listino non valido");
  const models: ModelPrice[] = [];
  for (const entry of payload.data as ModelGroup[]) {
    if (typeof entry?.model_group !== "string" || !entry.model_group.trim()) continue;
    const providers = Array.isArray(entry.providers)
      ? entry.providers.filter(
          (value): value is string => typeof value === "string" && !!value.trim(),
        )
      : [];
    models.push({
      name: entry.model_group,
      provider: providers.length ? providers.join(", ") : undefined,
      input: nonNegativeNumber(entry.input_cost_per_token),
      output: nonNegativeNumber(entry.output_cost_per_token),
      cacheRead: nonNegativeNumber(entry.cache_read_input_token_cost),
      cacheWrite: nonNegativeNumber(entry.cache_creation_input_token_cost),
    });
  }
  return models.sort((a, b) => {
    const byInput = (b.input ?? Number.NEGATIVE_INFINITY) - (a.input ?? Number.NEGATIVE_INFINITY);
    if (byInput !== 0) return byInput;
    const byOutput =
      (b.output ?? Number.NEGATIVE_INFINITY) - (a.output ?? Number.NEGATIVE_INFINITY);
    return byOutput || a.name.localeCompare(b.name);
  });
}

function perMillion(value?: number): string {
  return value === undefined ? "n/d" : price.format(value * 1_000_000);
}

async function monthlySpend(signal: AbortSignal): Promise<{ month: string; total: number }> {
  const { origin, apiKey } = config();
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const identity = await get<KeyInfo>(new URL("/key/info", origin), apiKey, signal);
  const userId = identity?.info?.user_id;
  if (typeof userId !== "string" || !userId.trim())
    throw new Error("la chiave non identifica un utente");
  const url = new URL("/user/daily/activity/aggregated", origin);
  url.search = new URLSearchParams({
    user_id: userId,
    start_date: `${month}-01`,
    end_date: today,
  }).toString();
  const activity = await get<Activity>(url, apiKey, signal);
  const total = activity?.metadata?.total_spend;
  if (typeof total !== "number" || !Number.isFinite(total))
    throw new Error("totale utente assente nella risposta");
  return { month, total };
}

export default Plugin.define({
  id: "opencode-litellm-monthly-spend.tui",
  async setup(context) {
    storedConfig = await readConfig();
    if (!storedConfig && process.env.LITELLM_URL && process.env.LITELLM_API_KEY) {
      try {
        await configureFromEnvironment();
      } catch {
        storedConfig = undefined;
      }
    }
    const [state, setState] = createSignal<SpendState | undefined>();
    let busy = false;
    let stopped = false;

    const refresh = async () => {
      if (busy || stopped) return;
      busy = true;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      try {
        const result = await monthlySpend(controller.signal);
        if (!stopped) setState({ ...result, updatedAt: Date.now() });
      } catch (error) {
        if (!stopped) {
          const message = error instanceof Error ? error.message : "aggiornamento non riuscito";
          const previous = state();
          setState(
            previous
              ? { ...previous, error: message }
              : {
                  month: new Date().toISOString().slice(0, 7),
                  total: 0,
                  updatedAt: 0,
                  error: message,
                },
          );
        }
      } finally {
        clearTimeout(timeout);
        busy = false;
      }
    };

    const timer = setInterval(() => void refresh(), REFRESH_MS);
    void refresh();

    const unregisterSlot = context.ui.slot({
      append: "home.footer.status",
      render: () => {
        const current = state();
        if (!current) return <text fg={context.theme.text.muted}>LiteLLM · caricamento…</text>;
        const value = current.updatedAt
          ? currency.format(current.total)
          : (current.error ?? "non disponibile");
        const age = current.updatedAt
          ? ` · ${Math.max(0, Math.floor((Date.now() - current.updatedAt) / 60_000))}m`
          : "";
        const warning = current.error ? ` · non aggiornato: ${current.error}` : "";
        return (
          <text fg={current.error ? context.theme.text.warning : context.theme.text.muted}>
            {`LiteLLM ${current.month} · ${value}${age}${warning}`}
          </text>
        );
      },
    });

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "opencode-litellm-monthly-spend.setup",
          title: "Configura o aggiorna credenziali LiteLLM",
          group: "LiteLLM",
          palette: true,
          slash: { name: "litellm-setup" },
          run: async () => {
            try {
              await configureFromEnvironment();
              setState(undefined);
              await refresh();
              context.ui.toast.show({
                message: "Configurazione LiteLLM salvata",
                variant: "success",
              });
            } catch (error) {
              context.ui.toast.show({
                message: error instanceof Error ? error.message : "Configurazione non riuscita",
                variant: "error",
              });
            }
          },
        },
        {
          id: "opencode-litellm-monthly-spend.forget",
          title: "Rimuovi credenziali LiteLLM salvate",
          group: "LiteLLM",
          palette: true,
          slash: { name: "litellm-forget" },
          run: async () => {
            try {
              await rm(CONFIG_PATH, { force: true });
              storedConfig = undefined;
              setState({
                month: new Date().toISOString().slice(0, 7),
                total: 0,
                updatedAt: 0,
                error: "configura con /litellm-setup",
              });
              context.ui.toast.show({ message: "Credenziali LiteLLM rimosse", variant: "success" });
            } catch {
              context.ui.toast.show({
                message: "Impossibile rimuovere la configurazione",
                variant: "error",
              });
            }
          },
        },
        {
          id: "opencode-litellm-monthly-spend.refresh",
          title: "Aggiorna spesa LiteLLM",
          group: "LiteLLM",
          palette: true,
          slash: { name: "litellm-spend", aliases: ["refresh"] },
          run: async () => {
            await refresh();
            const current = state();
            context.ui.toast.show({
              title: "Spesa LiteLLM",
              message: current?.updatedAt
                ? currency.format(current.total) + " · " + current.month
                : (current?.error ?? "Non disponibile"),
              variant: current?.error ? "error" : "success",
            });
          },
        },
        {
          id: "opencode-litellm-monthly-spend.models",
          title: "Listino modelli LiteLLM",
          group: "LiteLLM",
          palette: true,
          slash: { name: "litellm-models", arguments: true },
          run: async (filter) => {
            let origin: string;
            let apiKey: string;
            try {
              ({ origin, apiKey } = config());
            } catch (error) {
              context.ui.toast.show({
                message: error instanceof Error ? error.message : "Configurazione mancante",
                variant: "error",
              });
              return;
            }
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 15_000);
            try {
              const payload = await get<ModelInfo>(
                new URL("/model_group/info", origin),
                apiKey,
                controller.signal,
              );
              const needle = (filter ?? "").trim().toLocaleLowerCase();
              const models = parseModelPrices(payload).filter(
                (model) =>
                  !needle ||
                  model.name.toLocaleLowerCase().includes(needle) ||
                  model.provider?.toLocaleLowerCase().includes(needle),
              );
              if (!models.length) {
                context.ui.toast.show({
                  message: needle
                    ? "Nessun modello trovato per “" + needle + "”"
                    : "Nessun modello disponibile",
                  variant: "info",
                });
                return;
              }
              const lines = models
                .slice(0, 12)
                .map(
                  (model) =>
                    model.name +
                    ": " +
                    perMillion(model.input) +
                    " / " +
                    perMillion(model.output) +
                    " USD per 1M token",
                );
              if (models.length > 12)
                lines.push(
                  "… e altri " + (models.length - 12) + "; restringi con /litellm-models <filtro>",
                );
              await context.ui.dialog.alert({
                title: "LiteLLM · listino (" + models.length + ")",
                message: lines.join("\n"),
              });
            } catch (error) {
              context.ui.toast.show({
                message:
                  error instanceof Error
                    ? "Listino non disponibile: " + error.message
                    : "Listino non disponibile",
                variant: "error",
              });
            } finally {
              clearTimeout(timeout);
            }
          },
        },
      ],
    }));

    return () => {
      stopped = true;
      clearInterval(timer);
      unregisterSlot();
    };
  },
});
