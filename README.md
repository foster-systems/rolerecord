# Graphlog Career

Your career record, kept by your AI assistant. Build it once from your old
CVs and LinkedIn profile, keep it current with a two-minute weekly check-in,
and get a CV and cover letter tailored to every job you apply for, written
from the whole truth of your career. Free, with no subscription and no card.
More at [graphlog.ai](https://graphlog.ai).

Graphlog Career comes in two parts:

- **The connector** keeps your career record and gives your assistant the
  tools to read and update it. It works on its own.
- **The skill**, in this repository, tells your assistant what a good
  record, weekly check-in and tailored CV look like, and how to guide you.
  With it, you get the best out of Graphlog.

## 1. Add Graphlog to your assistant

### Claude

<details name="plan" open>
<summary>Pro, Max or Ultra</summary>

1. **Add the marketplace.**
   1. [Open **Customize → Plugins**](https://claude.ai/customize/plugins) in Claude.
   2. Click **Add**, then **Add marketplace**.
   3. Choose **Add from a repository**.
   4. Paste `foster-systems/graphlog-career` and pick it.
   5. Click **Sync**.
2. **Add the plugin.**
   1. Click **Add** next to Graphlog Career.
3. **Connect.**
   1. Open its **Connectors** tab.
   2. Click **Connect**, then **Continue**, then **Add**.
   3. Sign in with your email address and the code we send you.

</details>

<details name="plan">
<summary>Team or Enterprise</summary>

1. **Your owner adds the connector.**
   1. [Open **Organization settings → Connectors**](https://claude.ai/admin-settings/connectors).
   2. Click **Add**, then **Custom**, then **Web**.
   3. Enter the name `Graphlog Career`
   4. Enter the URL [https://career.graphlog.ai/mcp](https://career.graphlog.ai/mcp)
   5. Click **Continue**, then **Add**.
2. **Add the marketplace.**
   1. [Open **Customize → Plugins**](https://claude.ai/customize/plugins) in Claude.
   2. Click **Add**, then **Add marketplace**. No **Add marketplace**? Ask an owner
      to add it in **Organization settings → Plugins & skills** and make Graphlog
      Career available to members.
   3. Paste `foster-systems/graphlog-career` and pick it.
   4. Click **Sync**.
3. **Add the plugin.**
   1. Click **Add** next to Graphlog Career.
4. **Connect.**
   1. Open its **Connectors** tab.
   2. Click **Connect**.
   3. Sign in with your email address and the code we send you.

</details>

<details name="plan">
<summary>Free</summary>

1. **Add the connector.**
   1. [Open the connector form](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Graphlog%20Career&connectorUrl=https%3A%2F%2Fcareer.graphlog.ai%2Fmcp).
   2. Click **Continue**, then **Add**.
   3. Sign in with your email address and the code we send you.
2. **Download the skill.**
   1. Download [graphlog-career.zip](https://github.com/foster-systems/graphlog-career/releases/download/skill/graphlog-career.zip) and keep it zipped.
3. **Upload the skill.**
   1. [In Claude](https://claude.ai/new), open **Customize → Skills**.
   2. Click **+**, then **Create skill**, then **Upload a skill**.
   3. Choose the file.

</details>

### Grok Bot

1. **Add the connector.**
   1. In the Grok Bot desktop app, open **Connect apps**.
   2. Choose **Add a custom connector**, at the bottom.
   3. Enter the name `Graphlog Career`
   4. Pick the type **Remote HTTPS**.
   5. Enter the server URL [https://career.graphlog.ai/mcp](https://career.graphlog.ai/mcp)
   6. Choose **Add plugin**.
2. **Connect.**
   1. In **Connect apps**, open Graphlog Career and choose **Authenticate**.
   2. Sign in with your email address and the code we send you.

## 2. Say "Graphlog"

Open a new chat and say:

> Graphlog

In Grok Bot, open your Bot from the sidebar and say it there.

It wakes Graphlog up: your assistant shows its home, where your record
stands and a choice of what to do next.

## Optional: stop Claude asking each time

By default, Claude asks before using a connector's tools. To let Graphlog work without asking:

1. [Open **Customize → Connectors**](https://claude.ai/customize/connectors/yours) and select Graphlog Career.
2. Under **Tool permissions**, set each group to **Always allow**, top to bottom.

## What it runs

The skill is plain text: no code, no scripts. For tailoring, your assistant
opens the job link you give and looks up the company. The
connector is the Graphlog Career server at `https://career.graphlog.ai/mcp`,
which stores your career record in the EU.
It never calls an AI model; your assistant does all the thinking. Read the
[privacy notice](https://graphlog.ai/privacy).

Questions: support@graphlog.ai.
