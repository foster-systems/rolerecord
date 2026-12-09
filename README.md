# RoleRecord

Your career record, kept by your AI assistant. Build it once from your old
CVs and LinkedIn profile, keep it current with a two-minute weekly check-in,
and get a CV and cover letter tailored to every job you apply for, written
from the whole truth of your career. More at [rolerecord.com](https://rolerecord.com).

RoleRecord is open source: host it yourself, with no RoleRecord fee, with the
[hosting guide](docs/self-hosting.md). Hosting by RoleRecord is optional: 14 days
free with no card, then USD 20 a year, VAT included. The steps below connect
the hosted service.

RoleRecord comes in two parts:

- **The connector** keeps your career record and gives your assistant the
  tools to read and update it. It works on its own.
- **The skill**, in this repository, tells your assistant what a good
  record, weekly check-in and tailored CV look like, and how to guide you.
  With it, you get the best out of RoleRecord.

## 1. Add RoleRecord to your assistant

### Claude

<details name="plan" open>
<summary>Pro, Max or Ultra</summary>

1. **Add the marketplace.**
   1. [Open **Customize → Plugins**](https://claude.ai/customize/plugins) in Claude.
   2. Click **Add**, then **Add marketplace**.
   3. Choose **Add from a repository**.
   4. Paste `foster-systems/rolerecord` and pick it.
   5. Click **Sync**.
2. **Add the plugin.**
   1. Click **Add** next to RoleRecord.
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
   3. Enter the name `RoleRecord`
   4. Enter the URL [https://app.rolerecord.com/mcp](https://app.rolerecord.com/mcp)
   5. Click **Continue**, then **Add**.
2. **Add the marketplace.**
   1. [Open **Customize → Plugins**](https://claude.ai/customize/plugins) in Claude.
   2. Click **Add**, then **Add marketplace**. No **Add marketplace**? Ask an owner
      to add it in **Organization settings → Plugins & skills** and make RoleRecord
      available to members.
   3. Paste `foster-systems/rolerecord` and pick it.
   4. Click **Sync**.
3. **Add the plugin.**
   1. Click **Add** next to RoleRecord.
4. **Connect.**
   1. Open its **Connectors** tab.
   2. Click **Connect**.
   3. Sign in with your email address and the code we send you.

</details>

<details name="plan">
<summary>Free</summary>

1. **Add the connector.**
   1. [Open the connector form](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=RoleRecord&connectorUrl=https%3A%2F%2Fapp.rolerecord.com%2Fmcp).
   2. Click **Continue**, then **Add**.
   3. Sign in with your email address and the code we send you.
2. **Download the skill.**
   1. Download [rolerecord.zip](https://github.com/foster-systems/rolerecord/releases/download/skill/rolerecord.zip) and keep it zipped.
3. **Upload the skill.**
   1. [In Claude](https://claude.ai/new), open **Customize → Skills**.
   2. Click **+**, then **Create skill**, then **Upload a skill**.
   3. Choose the file.

</details>

### Grok Bot

1. **Add the connector.**
   1. In the Grok Bot desktop app, open **Connect apps**.
   2. Choose **Add a custom connector**, at the bottom.
   3. Enter the name `RoleRecord`
   4. Pick the type **Remote HTTPS**.
   5. Enter the server URL [https://app.rolerecord.com/mcp](https://app.rolerecord.com/mcp)
   6. Choose **Add plugin**.
2. **Connect.**
   1. In **Connect apps**, open RoleRecord and choose **Authenticate**.
   2. Sign in with your email address and the code we send you.

## 2. Say "RoleRecord"

Open a new chat and say:

> RoleRecord

In Grok Bot, open your Bot from the sidebar and say it there.

It wakes RoleRecord up: your assistant shows its home, where your record
stands and a choice of what to do next.

## Optional: stop Claude asking each time

By default, Claude asks before using a connector's tools. To let RoleRecord work without asking:

1. [Open **Customize → Connectors**](https://claude.ai/customize/connectors/yours) and select RoleRecord.
2. Under **Tool permissions**, set each group to **Always allow**, top to bottom.

## What it runs

The skill is plain text: no code, no scripts. For tailoring, your assistant
opens the job link you give and looks up the company. The
connector is the RoleRecord server at `https://app.rolerecord.com/mcp`,
which stores your career record in the EU.
It never calls an AI model; your assistant does all the thinking. Read the
[privacy notice](https://rolerecord.com/privacy).

## Host it yourself

RoleRecord's server is open source under the AGPL-3.0 or later, in this repository beside the plugin. To
run your own on Cloudflare, with no trial and no payment, follow the
[hosting guide](docs/self-hosting.md).

Questions: support@rolerecord.com.
