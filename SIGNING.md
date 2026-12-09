# Code signing

The release workflow uses three GitHub environments in **Forward-Future/folio**. Keep Apple credentials in
`release-macos`, Azure credentials in `release-windows`, and the successor apt signing subkey in `release-linux`.
Configure each environment to accept only release tags matching `v*` and require an independent release reviewer.
Protect the creation, update and deletion of those tags with a repository ruleset. These controls are configured
in GitHub. A workflow file in a tag cannot enforce restrictions on someone who can change that file.

For an existing deployment, provision the environment secrets from your signing credential store, verify the
expected credential names in each environment, then remove the repository-level copies. Rotate credentials that
may have been exposed previously. If the apt key exists only as a non-exportable GitHub secret, retain the
working key until a planned signing-key transition can reach installed clients. Windows builds can run unsigned
and macOS builds use an ad-hoc signature until those platform credentials are configured.

## macOS: Apple Developer ID (signing + notarization)

What it fixes: no "can't verify the developer" block on first launch, and **Macs install updates automatically** (the
build sets `folioMacSigned`, which turns on silent updates in `electron/main.cjs`).

1. Enroll in the [Apple Developer Program](https://developer.apple.com/programs/enroll/) (US$99/year). An organization
   enrollment needs a D-U-N-S number and shows the company name; an individual enrollment shows your name.
2. In [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources/certificates/list), create a
   **Developer ID Application** certificate. On a Mac: Keychain Access → Certificate Assistant → Request a Certificate
   from a Certificate Authority, upload the request, download the certificate, and double-click it.
3. In Keychain Access, right-click the certificate → **Export** as `.p12` with a strong password.
4. Create an [app-specific password](https://account.apple.com) for your Apple ID (Sign-In and Security →
   App-Specific Passwords), and find your **Team ID** on the [membership page](https://developer.apple.com/account).
5. Add the secrets:

   ```sh
   base64 -i DeveloperID.p12 | gh secret set MAC_CERTIFICATE_P12_BASE64 --env release-macos --repo Forward-Future/folio
   gh secret set MAC_CERTIFICATE_PASSWORD --env release-macos --repo Forward-Future/folio      # the .p12 password
   gh secret set APPLE_ID --env release-macos --repo Forward-Future/folio                      # your Apple ID email
   gh secret set APPLE_APP_SPECIFIC_PASSWORD --env release-macos --repo Forward-Future/folio
   gh secret set APPLE_TEAM_ID --env release-macos --repo Forward-Future/folio
   ```

The next `npm run release` produces a signed, notarized Mac app. Macs running an earlier, unsigned Folio still see the
"download" prompt once; after installing the signed version, updates are automatic.

## Windows signing

Use [Microsoft Artifact Signing](https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart) with a
**Public Trust** certificate for Forward Future. Smart App Control checks the code that runs inside both
downloads. [SmartScreen can still warn about new downloads](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options)
while they build reputation.

1. Register `Microsoft.CodeSigning` in the Azure subscription. Create a Basic Artifact Signing account and
   complete **Public** organization identity validation in the Azure portal. After approval, create a **Public
   Trust** certificate profile. Use its regional signing endpoint.
2. Create an Entra application with a [GitHub federated credential](https://github.com/Azure/artifact-signing-action/blob/main/docs/OIDC.md)
   using issuer `https://token.actions.githubusercontent.com` and audience `api://AzureADTokenExchange`.
   Use the exact subject below. This repository uses [immutable IDs](https://docs.github.com/en/actions/reference/security/oidc),
   so a subject with just the owner and repository names will fail.

   ```sh
   gh api repos/Forward-Future/folio/actions/oidc/customization/sub --jq '.sub_claim_prefix + ":environment:release-windows"'
   ```

   Grant its service principal only the [Artifact Signing Certificate Profile Signer](https://learn.microsoft.com/en-us/azure/artifact-signing/tutorial-assign-roles)
   role on that profile. The release job signs in with a short-lived token. No client secret is needed.
3. In the protected [release-windows environment](https://github.com/Forward-Future/folio/settings/environments),
   add the secrets below. Use the full certificate subject as Windows prints it, including `CN=`, punctuation,
   and quotes. The installed app checks that identity on future updates.

   ```sh
   for key in AZURE_TENANT_ID AZURE_CLIENT_ID AZURE_SUBSCRIPTION_ID AZURE_SIGNING_ENDPOINT \
     AZURE_SIGNING_ACCOUNT AZURE_SIGNING_PROFILE AZURE_SIGNING_PUBLISHER; do
     gh secret set "$key" --env release-windows --repo Forward-Future/folio
   done
   gh variable set WINDOWS_SIGNING_REQUIRED --body true --env release-windows --repo Forward-Future/folio
   ```

4. Release with `npm run release`. Once signing is required, missing settings stop the build even if all secrets
   disappear. The Windows job checks embedded signatures, timestamps and the publisher on the installer, portable
   executable, app and helpers. It also checks that the update feed points to the final installer. Before closing
   the issue, test both downloads and an installed update on Windows 11 with Smart App Control enabled.

## Linux apt signing bridge

Release 1.10.9 uses the repository's existing `APT_SIGNING_KEY`. Its primary fingerprint is
`B3376868EE2283896C2B8ABDC455276CCAE03757`. The package installs that public key alongside the successor
primary `01AF1CBF971E5482C0641A6EEE0067F5E3B548FC`. The signing subkey
`044910C952671F192A495B35E6BB76278A601D69` is provisioned as `APT_SIGNING_KEY_NEXT` in `release-linux`.
The build checks both repository signatures using only the certificate from pre-bridge installations. It also
checks the signed package index, the .deb digest and version, and the public keyring inside the .deb.

Keep the bridge release and its signed apt metadata available at the immutable `v1.10.9` release URL.
Clients must install the bridge package before a successor-only feed can work; refreshing the index alone is
insufficient. Clients that miss the bridge can temporarily point their existing Folio apt source to
`https://github.com/Forward-Future/folio-releases/releases/download/v1.10.9` with the same `signed-by`
keyring and `./` distribution, install the bridge through apt, then restore the normal latest-release URL.

Before a future cutover, independently escrow and test recovery of the successor primary key, confirm the
deployment window and legacy-client recovery path, and change both the workflow's secret mapping and the
signer fingerprint in `scripts/apt-repo.sh`. Retire the old secret only after validating the new feed.
