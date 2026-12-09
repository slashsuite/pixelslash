# PixelSlash Privacy Policy

Last updated: 9 December 2026.

## Who we are

PixelSlash is run by **Hack Cove (Pty) Ltd**, a company registered in South Africa (registration number 2026/250935/07, registered office 61 Valentyn Rd, Tijgerhof, Cape Town, 7441, Western Cape, South Africa). This policy explains what personal information the hosted PixelSlash service at pixelslash.dev (the "Service") handles, why, and what you can do about it.

We follow the Protection of Personal Information Act, 2013 (**POPIA**). For people in the European Economic Area and the United Kingdom, we also follow the **GDPR**.

Questions, requests and complaints: **hello@hack-cove.com**. Our Information Officer under POPIA is Jacobus Langner, at the same address.

## What this policy covers

- **The hosted Service at pixelslash.dev.** This policy covers it.
- **The PixelSlash command line tool.** It runs on your machine and sends nothing unless you tell it to upload, and then only to the server you name. What it sends to pixelslash.dev is covered here; what stays on your machine never reaches us.
- **A self-hosted PixelSlash server.** If you or your company run PixelSlash yourselves, that server's operator is responsible for it. We receive nothing from it.
- **slashslash.build.** This policy covers the Service at pixelslash.dev only. It does not cover slashslash.build, the website where this policy and the documentation are published.

## Two roles

- **Your account.** For the information we need to sign you in and run your account, we decide how it is used. We are the "responsible party" under POPIA and the "controller" under the GDPR.
- **Your organisation's content.** For the screenshots and other content your organisation uploads, we act on your organisation's instructions. We are its "operator" under POPIA and "processor" under the GDPR, and our Data Processing Addendum applies.

## What we collect

**When you sign in with GitHub**, we ask GitHub for permission to read your profile and email addresses (the scopes `read:user` and `user:email`). We keep your GitHub user id, username, display name, avatar link and, if GitHub has verified it, your primary email address. We do not keep the GitHub access token.

**When you sign in with Google**, we ask for `openid email profile`. We keep your Google account id, your email address (only if Google has verified it), your name and your avatar link.

**When you use the Service**, we keep:

- your organisations, your role in each (owner or member), and the projects in them;
- invitations, which name the invited person's GitHub username or email address, and who sent them;
- upload tokens you or your organisation create;
- review activity, such as who accepted or rejected a change, or who changed an ignore area;
- AI model settings, if an owner configures a model (the model's address, name and API key; the key is stored encrypted).

**Content your organisation uploads**: screenshots (PNG), diff results, masks and ignore areas, build briefs, git details (repository, branch, commit, pull request number) and AI explanations of changes. This content is not meant to hold personal information. If a screenshot shows a page with personal information on it, that information is in the content, and the uploading organisation is responsible for it.

**Technical information.** Like every website, the Service receives your IP address and browser details with each request. We use your IP address to limit how often anyone can try to sign in or call the API, to stop abuse. Our hosting provider, Cloudflare, keeps request logs for us. [CONFIRM: how long the Cloudflare Workers logs are kept on our account.]

**What we do not do.** We do not use analytics, advertising or tracking cookies. We do not send you marketing email; the Service sends no email at all. We do not sell your personal information.

## Cookies

The Service sets only these cookies, all needed for it to work:

| Cookie | What it is for | How long |
| --- | --- | --- |
| `ps_session` | Keeps you signed in. We store only a hash of it. | 30 days, or until you sign out |
| `ps_oauth_state` | Protects the GitHub sign-in against forgery. | 10 minutes |
| `ps_google_state`, `ps_google_verifier` | Protect the Google sign-in against forgery. | 10 minutes |
| `ps_theme` | Remembers light or dark mode, if you choose one. | 1 year |

## Why we use it

- To sign you in and run your account and organisations (the contract with you, and our legitimate interest in running the Service).
- To store, compare and show your organisation's screenshots, and to post its results to GitHub when it installs our GitHub App (the contract with your organisation).
- To keep the Service secure and working: rate limits, error reports and logs (our legitimate interest in a secure, reliable service).
- To meet legal obligations.

## Who we share it with

We use these service providers ("sub-processors") to run the Service. Each receives only what it needs.

| Provider | What it does for us | What it receives |
| --- | --- | --- |
| Cloudflare, Inc. | Hosting: runs the Service and stores its database, files and work queue (Workers, D1, R2, Queues); request logs and rate limiting. | Everything the Service stores, and each request. |
| GitHub, Inc. | Sign-in with GitHub; the PixelSlash Review GitHub App, which posts a commit status and one comment on your pull requests. | Sign-in requests; build results for repositories where your organisation installed the App. |
| Google LLC | Sign-in with Google. | Sign-in requests. |
| Functional Software, Inc. (Sentry) | Error reports from the Service's server and from your browser. | A message, a stack trace, the release and the environment. Before a report leaves, we remove request bodies, cookies, query strings, sign-in headers, tokens, the user and any image data. No screenshot is ever sent. |

The Cloudflare D1 database runs in Western Europe. Sentry stores error reports in its United States data region. [CONFIRM: the contracting entity of each provider for our account, the location of the Cloudflare R2 buckets, and the country or region where GitHub and Google store the data.]

We may also disclose information when the law requires it.

## AI explanations

The Service sends nothing to any AI model unless an owner of your organisation or project configures one in its settings. Then, after each upload, the Service sends **that model endpoint**:

- for each changed region: three crops (before, after and the difference), cut to the region plus 16 pixels on each side, never a whole screenshot; and
- for the build summary: text only (screenshot names, counts, the notes on the changed regions, and the build's brief if one was given).

The endpoint, its provider and its API key are chosen by your organisation, so that provider is your organisation's provider, not ours. What it does with the data is governed by your organisation's agreement with it.

## International transfers

Our providers may process data outside South Africa and outside the European Economic Area. Where POPIA or the GDPR requires it, we rely on the providers' data processing terms, including the European Commission's Standard Contractual Clauses, to protect it. [CONFIRM: that each provider's data processing terms are accepted on our account.]

## How long we keep it

- **Account information** is kept while your account exists. There is no self-service way to delete an account yet: email hello@hack-cove.com and we will delete it within 30 days.
- **Sessions** end after 30 days, or when you sign out.
- **Organisation content** is kept until an owner deletes it or the organisation, or until the agreement ends.
- **When an owner deletes an organisation**, it leaves the Service at once, and its builds, screenshots and other content are erased within a day.
- **Backups.** We back up the database (not the screenshot files) daily and keep each backup for 30 days, and our database host keeps a 30-day point-in-time history. So data deleted from the Service is gone from backups within about 31 days.

## Your rights

You may ask us to give you access to, correct or delete your personal information, and you may object to how we use it. In the European Economic Area and the United Kingdom you may also ask us to restrict its use or to give you a copy in a portable format. An owner can export an organisation's builds and review decisions as JSON from the Service.

Email hello@hack-cove.com. We will answer within 30 days. If your information is in an organisation's content, we will pass your request to that organisation, since it decides what happens to it.

If you are not satisfied, you may complain to South Africa's Information Regulator (inforegulator.org.za), or, in the European Economic Area or the United Kingdom, to your local data protection authority.

## Security

Traffic to the Service is encrypted. We store only a hash of each session, store model API keys encrypted, serve screenshots through short-lived signed links, and keep each organisation's data separate. If a breach affects your personal information, we will tell you and the regulator as the law requires.

## Children

The Service is for businesses and is not meant for anyone under 18.

## Changes

We will post any change to this policy here, with a new date, and tell account owners by email or in the Service before a material change takes effect.

## Contact

Hack Cove (Pty) Ltd (registration number 2026/250935/07), 61 Valentyn Rd, Tijgerhof, Cape Town, 7441, Western Cape, South Africa, hello@hack-cove.com. Information Officer: Jacobus Langner, hello@hack-cove.com.
