# Agyvora

**Beyond Agent Boundaries.**

[English](../../README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

Agyvora relie Antigravity à OpenCode. Choisissez un modèle, joignez des fichiers, suivez les actions et déléguez des tâches dans la même conversation.

[OpenCode V2](https://opencode.ai/docs/) · [Antigravity CLI](https://antigravity.google/docs/getting-started/) · [ACP](https://antigravity.google/docs/ide/extensions/acp/) · [Google](https://antigravity.google/terms/) · [SECURITY.md](../SECURITY.md) · [MIT License](../../LICENSE)

**Avant la connexion :** ce projet indépendant ne bénéficie d’aucune certification Google. La licence MIT couvre l’extension. Les conditions de Google, de votre organisation et du modèle choisi régissent les services. Employez le moteur officiel intact via les interfaces prises en charge. Il est interdit d’utiliser directement les identifiants de l’abonnement dans un logiciel tiers, de modifier ou contourner le moteur, de le transformer en relais de modèles ou en service d’inférence externe, ou de partager, mutualiser ou revendre des droits individuels. Des personnes peuvent examiner les interactions enregistrées. Évitez les informations confidentielles. Vous assumez les autorisations, les actions et les frais.

## Fonctionnement

```mermaid
flowchart TD
  Start(["Envoyer une tâche dans OpenCode"]) --> Plugin["Agyvora · extension locale"]
  Plugin -->|ACP| CLI["CLI officielle AGY"]
  CLI -->|Requête au modèle| Cloud["Service Google et modèle"]
  CLI -->|Outil MCP| Gate{"OpenCode autorise l’action ?"}
  Gate -->|Oui| Run["Exécuter localement"]
  Gate -->|Non| Stop["Signaler le refus"]
  Cloud --> Reply["AGY traite les résultats"]
  Run --> Reply
  Stop --> Reply
  Reply --> End(["OpenCode affiche la réponse et les modifications"])
```

L’extension serveur vérifie l’hôte et la CLI, détecte les modèles et échange les messages ACP sur les flux standard. AGY gère l’authentification et les décisions de l’agent. Agyvora associe les sessions au projet et à la connexion, relaie les réponses, les différences, les demandes d’autorisation et les annulations. Le pont MCP propre à chaque session respecte les autorisations d’OpenCode. Les actions natives d’AGY suivent leurs propres règles. Build peut modifier les fichiers automatiquement. Plan ne fournit aucun isolement. Le changement de modèle ou la reprise de l’historique peut transmettre des pièces jointes et des résultats d’outils.

## Prérequis

Node.js 22.13.0 ou ultérieur, OpenCode V2 et la CLI officielle AGY. L’archive fonctionne sans installation npm, Python, TypeScript global ni installation séparée de Bun.

| Composant | Minimum | Version de secours |
| --- | --- | --- |
| OpenCode | 2.6.7 | 2.7.0 |
| AGY | 1.6.5 | 1.6.7 |

OpenCode doit fournir `session.context` et `session.form` (`create`, `get`, `cancel`). Si une fonction manque, utilisez la version de secours indiquée.

Les versions stables compatibles d’une même version majeure sont acceptées. Les images, les branches de conversation et les compteurs dépendent de l’hôte. Une incompatibilité ou un échec de négociation ACP v1 bloque le chargement. L’extension ne lance aucune mise à jour automatique.

Cibles : macOS arm64, Linux x64 et Windows x64. macOS accepte une empreinte connue, une signature Google avec notarisation ou une empreinte définie manuellement. Linux et Windows exigent cette dernière et utilisent OpenCode pour les modifications. Seul macOS accepte les écritures directes par ACP. Windows utilise des canaux nommés locaux. Évitez les partages réseau et chemins de périphériques. WSL dispose de son propre environnement Linux.

En mode Plan, le pont OpenCode autorise uniquement la lecture, la recherche, les consultations de code et les requêtes Git autorisées. Les commandes, modifications, délégations et outils inconnus sont bloqués. AGY et les autres services ont leurs propres contrôles. Si les événements cessent, lancez `/reload` pour restaurer les conversations et les menus.

## Installation

### Recommandé : une seule commande (OpenCode 2.7.0)

Vérifiez l’éditeur npm et le résultat de la comparaison dans la [version GitHub](https://github.com/aether-dev365/opencode-agyvora/releases/tag/v1.0.0). Utilisez le registre public npm.

```sh
opencode plugin add opencode-agyvora@1.0.0
```

OpenCode installe l’extension globalement sans téléchargement manuel. Pour une vérification indépendante, comparez au préalable `npm view opencode-agyvora@1.0.0 dist.integrity --registry=https://registry.npmjs.org/` au SHA-512 de la version. Arrêtez si la valeur manque ou diffère.

1. Vérifiez AGY et connectez-vous avec `agy` (étapes 2–3 ci-dessous). Lancez `/reload` et `/agy-doctor` dans un projet vide de confiance.
2. `/connect` → **AGY Agent** → `/models`. Par défaut, `confirmProject` vaut `false` : le contexte peut partir sans confirmation. Pour demander confirmation, remplacez l’entrée globale par l’exemple de l’étape 4 avant la connexion.

Google peut conserver les données et les faire examiner par des personnes. Changer de fournisseur peut transmettre historique, pièces jointes et résultats des outils. Évitez les secrets. Vérifiez les deux systèmes d’autorisations : Build peut modifier automatiquement les fichiers et Plan ne les isole pas. La délégation peut consommer davantage de quota.

### Autre méthode : configuration ou installation manuelle

Après l’installation en ligne de commande, sautez l’étape 1 et évitez les doublons.

**Lien direct npm** · [Télécharger](https://registry.npmjs.org/opencode-agyvora/-/opencode-agyvora-1.0.0.tgz)

```text
https://registry.npmjs.org/opencode-agyvora/-/opencode-agyvora-1.0.0.tgz
```

**Commande npm** à exécuter dans un dossier vide. La même archive est disponible sur GitHub.

```sh
npm pack opencode-agyvora@1.0.0 --ignore-scripts --registry=https://registry.npmjs.org/
```

1. **GitHub :** téléchargez l’archive de la [version](https://github.com/aether-dev365/opencode-agyvora/releases/tag/v1.0.0) sans npm. **npm :** vérifiez l’[éditeur](https://www.npmjs.com/package/opencode-agyvora) et attendez la confirmation de la comparaison dans la version. Dans les deux cas, vérifiez le [SHA-256](https://github.com/aether-dev365/opencode-agyvora/releases/download/v1.0.0/opencode-agyvora-1.0.0.tgz.sha256). Arrêtez en cas de différence.

macOS: `shasum -a 256` · Linux: `sha256sum` · PowerShell: `Get-FileHash -Algorithm SHA256`

**npm** : OpenCode récupère à nouveau la version fixée à l’étape 4. Utilisez le même registre public vérifié. Aucune installation globale requise. **Méthode manuelle** : pour utiliser les fichiers vérifiés, lancez `tar -xzf opencode-agyvora-1.0.0.tgz`.

2. Connectez-vous avec `agy` et vérifiez ces commandes sur la machine du service OpenCode :

`node -v` · `opencode --version` · `agy --version` · `agy acp --help`

3. Localisez l’exécutable avec `command -v agy` ou `Get-Command agy.exe`. Vérifiez le SHA-256 de [l’archive officielle AGY](https://github.com/google-antigravity/antigravity-cli/releases) avant extraction. Calculez ensuite l’empreinte de **l’exécutable** vérifié. Définissez les variables avant de lancer le service.

```sh
export AGYVORA_PATH="/absolute/path/to/verified/agy"
export AGYVORA_SHA256="$(shasum -a 256 "$AGYVORA_PATH" | cut -d ' ' -f1)"
```

```powershell
$env:AGYVORA_PATH = 'C:\Tools\verified\agy.exe'
$env:AGYVORA_SHA256 = (Get-FileHash $env:AGYVORA_PATH -Algorithm SHA256).Hash
```

Sous Linux, `sha256sum` convient aussi. `AGYVORA_PATH` indique le chemin absolu de la CLI. Par défaut, la recherche porte sur `.local/bin` de l’utilisateur et les dossiers absolus de PATH. `AGYVORA_NODE` désigne le chemin absolu de Node pour les processus auxiliaires. `AGYVORA_SHA256` contient 64 chiffres hexadécimaux. Une différence bloque le démarrage. Vérifiez à nouveau après mise à jour. Conservez ces paramètres de confiance hors du projet.

4. Ajoutez une seule entrée au tableau `plugins` de `opencode.jsonc` sans écraser les autres. Pour une installation manuelle uniquement, remplacez le nom et la version par le chemin absolu du dossier `package`, par exemple `C:/Tools/Agyvora/package`.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-agyvora@1.0.0",
      "options": { "locale": "en", "confirmProject": true }
    }
  ]
}
```

5. Dans un projet vide de confiance, lancez `/reload` puis `/agy`. Sélectionnez **AGY Agent** avec `/connect`, un modèle précis avec `/models` et le niveau d’effort avec `/variants`. Revenez via `/sessions`. Une vraie requête peut consommer du quota. Échap ne peut annuler une action déjà terminée.

## Commandes du terminal

| Commande | Fonction |
| --- | --- |
| `/agy` | Aide, également via `/agy-help`. La commande `/help` reste disponible |
| `/agy-status` | Affiche la sélection AGY sans tester la connexion |
| `/agy-doctor` | Vérifie la version de l’hôte et indique les contrôles manuels |
| `/agy-usage` | Interroge explicitement le quota via `agy usage --json`, avec cache éventuel et sans appel au modèle |
| `/agy-about` | Licence et conditions |

## Configuration et comportement

| Option | Valeur par défaut | Effet |
| --- | --- | --- |
| `locale` | `en` | `zh-CN` pour le chinois simplifié, anglais sinon |
| `confirmProject` | `false` | Demande confirmation avant de partager le contexte du projet (recommandé) |
| `append` | `""` | Ajoute des instructions pour AGY |
| `agents` | `{}` | Associe les rôles OpenCode à des rôles AGY vérifiés |
| `defaultCustomizations` | `false` | Active les personnalisations par défaut de la CLI |
| `compactHost` | `false` | Utilise un rôle allégé pour les sessions principales Build et Plan |
| `compactHostScope` | `project` | Modèle de rôle `project` ou `user` |
| `childIdleMs` | `15000` | Délai d’inactivité des sessions enfants, 1000–300000 ms |

Autres délais en millisecondes : `sessionIdleMs`, `warmIdleMs`, `modelCacheMs`, `usageCacheMs`, `queryTimeoutMs`, `requestTimeoutMs`, `taskIdleMs`, `taskTimeoutMs`, `formTimeoutMs`, `cancelTimeoutMs`. Exemple : `"modelCacheMs": 300000, "queryTimeoutMs": 20000`. Une valeur incorrecte bloque le démarrage. Le projet ne peut assouplir les limites de sécurité.

Pour `compactHost`, vérifiez la sortie de `node host-profile.mjs` et enregistrez-la telle quelle en UTF-8 avec fins de ligne LF dans `.agents/agents/opencode-host-v1.md` du projet ou `.gemini/config/agents/opencode-host-v1.md` du répertoire personnel. Les rôles explicites ont priorité. Désactivez l’option si le modèle ou le pont manque. Le hook PreToolUse facultatif `opencode-hook.mjs` oriente les demandes vers les outils de l’hôte. Son installation est manuelle.

`/fork` crée une branche native si possible et sans risque, sinon une nouvelle conversation avec un historique visible limité. Orchestrator est expérimental et nécessite les modèles et niveaux d’effort requis. Agyvora ne peut vérifier le modèle exécuté à distance.

Si un autre chat reprend la conversation AGY liée, la reprise automatique ouvre une nouvelle conversation avec l’historique visible du chat actuel ou s’arrête si la conversation est en cours d’utilisation. `requestTimeoutMs` limite aussi chaque attente liée au stockage du projet. Les écritures en attente conservent leur ordre dans cet espace de travail.

## Mises à jour et FAQ

Le pied de page affiche le taux de succès du cache si la place le permet. Si le taux disparaît, élargissez le terminal.
Lorsque vous déplacez une conversation vers un autre espace de travail, les anciennes valeurs d’utilisation du contexte et de succès du cache disparaissent.

Si `plugin add` manque, utilisez l’exemple de configuration ci-dessus. Si la conversation est introuvable, utilisez `/new`.
`queryTimeoutMs` inclut l’attente de la vérification de la CLI. Si la recherche des modèles expire, vérifiez `agy models` dans l’environnement du service avant de réessayer.

En cas de commande absente, vérifiez la racine du dossier et la version, puis lancez `/reload`. Les commandes Markdown de développement sont distinctes. Pour les problèmes de connexion ou de quota, vérifiez l’environnement du service, l’authentification, la signature ou l’empreinte, `agy models` et la prise en charge de JSON. Contrôlez les deux systèmes d’autorisation et les hooks.

Pour mettre à jour ou revenir en arrière, changez la version npm ou le chemin du dossier vérifié, puis rechargez. Pour désinstaller, retirez l’entrée, rechargez et supprimez seulement le dossier dédié et les rôles ou hooks ajoutés manuellement. La connexion CLI et l’historique sont conservés.

## Développement

Les responsables comparent les versions cibles aux dernières versions stables de GitHub avec `npm run upstream`. Le script est absent de l’extension et ne collecte aucune donnée utilisateur ni ne lance de mise à jour.

Consultez docs/CONTRIBUTING.md, docs/configuration.md et docs/architecture.md dans le dépôt. `npm run docs:sync` signale les documents associés à mettre à jour. Installez les dépendances, vérifiez le code, testez puis validez l’archive.

`npm ci --ignore-scripts` → `npm run check` → `npm test` → `npm run pack:check`

`npm run format` · `npm run format:check` · `npm run lint` · `npm run typecheck` · `npm run docs:check` · `npm run coverage` · `npm run audit:dev`

`npm run ready` · `npm run review` · `npm run verify`
