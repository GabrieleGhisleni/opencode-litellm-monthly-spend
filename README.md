# OpenCode LiteLLM Monthly Spend

Plugin per [OpenCode](https://opencode.ai/) che mostra la **spesa mensile dell’utente LiteLLM** in USD, dal primo giorno del mese a oggi (UTC). L’attività è aggregata per utente su tutte le sue chiavi. Non invoca modelli.

Il pacchetto offre due interfacce:

- **OpenCode CLI/TUI:** spesa nella status bar e comandi slash, con credenziali nel file locale protetto `~/.config/opencode-litellm-monthly-spend.json`.
- **OpenCode Desktop:** pannello LiteLLM con spesa e configurazione; la chiave viene salvata nel portachiavi cifrato del sistema operativo tramite la capability GUI `secrets`.

## OpenCode Desktop

La parte GUI è sperimentale e richiede un host compatibile con il contract `1.22`. Il plugin è già configurato localmente in `~/.config/opencode/opencode.json` quando si usa questa checkout. Riavvia OpenCode Desktop e abilita **LiteLLM Monthly Spend** in **Settings → Extensions → Plugins** quando l’app chiede l’approvazione delle capability `network` e `secrets`.

Apri il pannello **LiteLLM Spend** dalla sezione pannelli/sessione o dal comando **LiteLLM: Apri spesa mensile** (`/litellm-spend`, scorciatoia `Mod+Shift+L`). Inserisci l’origine HTTPS del gateway e la chiave API nei campi del pannello, poi scegli **Salva credenziali**. La chiave è mascherata e conservata nel portachiavi OS; l’origine è salvata nello storage di OpenCode. Usa **Aggiorna** per ricaricare i dati e **Dimentica** per rimuovere credenziale e origine.

Se il Desktop non mostra il plugin, verifica che stia usando il server OpenCode locale e consulta **Settings → Extensions → Plugins**; la guida GUI è sperimentale e la sua API può cambiare con le release. Il package locale deve restare in `~/ion/projects/opencode-litellm-monthly-spend`.

## OpenCode CLI/TUI

La CLI legge la credenziale dal file locale:

```sh
# Primo avvio: impostare l’origine, inserire la chiave senza mostrarla e avviare OpenCode
export LITELLM_URL="https://litellm.example.com"
read -rs 'LITELLM_API_KEY?Chiave API LiteLLM: '
printf '\n'
export LITELLM_API_KEY
opencode
unset LITELLM_API_KEY
```

Al primo avvio il plugin salva URL e chiave in `~/.config/opencode-litellm-monthly-spend.json` con permessi `0600`. La chiave è in chiaro nel file; i permessi ne limitano l’accesso agli altri utenti locali ma non la cifrano. Per ruotarla, esporta nuovamente entrambe le variabili e usa `/litellm-setup`; `/litellm-forget` elimina il file.

Aggiungi il package locale a `~/.config/opencode/cli.json` (se non è già configurato):

```json
{
  "plugins": ["/Users/gabriele.ghisleni/ion/projects/opencode-litellm-monthly-spend"]
}
```

Comandi CLI: `/litellm-spend`, `/litellm-models [filtro]`, `/litellm-setup`, `/litellm-forget`.

## Uso LiteLLM e permessi

Il plugin usa questi endpoint in sola lettura:

- `GET /key/info` per identificare l’utente della chiave;
- `GET /user/daily/activity/aggregated` per la spesa del mese;
- la CLI inoltre usa `GET /model_group/info` per il listino.

La chiave deve poter accedere agli endpoint richiesti: una chiave limitata alle sole chiamate LLM può ricevere 401/403. Le richieste rifiutano redirect e hanno timeout. Il periodo è UTC dal primo giorno del mese alla data corrente.

## Sviluppo

```sh
pnpm install
pnpm check
```

La GUI è caricata da `gui/plugin.toml` e `gui/init.ts`; consulta la [guida ai plugin GUI](https://opencode.ai/docs/build/plugins/gui/). La parte CLI usa la [guida ai plugin TUI](https://opencode.ai/docs/build/plugins/cli/) e la [configurazione CLI](https://opencode.ai/docs/cli/plugins/).
