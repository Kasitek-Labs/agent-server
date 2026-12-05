# Accounts and registration

The workspace supports email/password accounts and keeps API keys for SDK,
CLI, and bootstrap access.

## Registration modes

Set `REGISTRATION_MODE`:

| Mode | Behavior |
|---|---|
| `setup` | Default for new installs. The first visitor creates the owner account, then registration locks. |
| `invite` | Registration requires an admin-created invite link. |
| `open` | Anyone can create an account. The first account becomes the owner/admin; later accounts are members. |
| `closed` | Registration is disabled. Only bootstrapped or admin-created accounts can sign in. |

## Bootstrap owner

For a new deployment, set:

```bash
BOOTSTRAP_ADMIN_EMAIL=admin@your-company.com
BOOTSTRAP_ADMIN_PASSWORD=a-long-random-password
BOOTSTRAP_ADMIN_NAME="Workspace Owner"
```

The API creates this owner once if the email does not already exist. It never
overwrites an existing password. Change the Compose dev defaults before
exposing the server.

## AI provider setup

After the owner signs in, open **Settings → AI provider**. Choose OpenAI,
OpenRouter, or a custom OpenAI-compatible endpoint, enter the API key and
default model, save, and run **Test connection**.

Provider keys are encrypted with `SECRETS_KEY` and are never returned by the
API. The model factory uses the tenant’s saved provider, falling back to the
deployment-level model credentials.

## Invites

An admin can create an invite from **Settings → Team**. The API returns a link
like:

```text
https://your-host/ui?invite=<token>&email=teammate@company.com
```

The invitee opens the link, sets a password, and is signed in. Invites expire
after seven days and can be accepted once. Email delivery can be wired to your
provider; the current implementation shows the invite link for the admin to
share.

## Sessions

Passwords are hashed with scrypt and a per-account salt. The browser never
stores the password or API key. Login creates an HttpOnly, SameSite=Strict
session and a short-lived per-login API key used by the BFF to call the server.

## API key fallback

The sign-in page has **Use an API key** for bootstrap and automation access.
Programmatic clients should continue to use API keys, not passwords.
