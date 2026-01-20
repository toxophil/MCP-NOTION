# MCP Notion server

Passerelle MCP pour lire/mettre a jour Notion et exposer des ressources aux LLM/agents (Codex, VS Code, scripts).

## Installation rapide
1. Node.js >= 18
2. `npm install`
3. Copier `.env.example` en `.env` puis renseigner `NOTION_TOKEN` (integration Notion avec droits lecture/ecriture).

## Lancer le serveur
- HTTP (streamable HTTP): `npm run start:http` puis pointer le client MCP sur `http://localhost:8800/mcp`
- Stdio (process local): `npm run start:stdio`

Variables utiles: `PORT`, `NOTION_TITLE_PROPERTY`, `NOTION_DEFAULT_PAGE_SIZE`, `NOTION_MAX_DEPTH`, `NOTION_MEMORY_DATABASE_ID` (base memoire par defaut).

## Ressources exposees
- `notion://page/{pageId}`: lit une page (proprietes + contenu en Markdown), autocompletion par recherche.
- `notion://database/{databaseId}`: extrait un aperçu Markdown des lignes d une base, autocompletion par recherche.

## Outils disponibles
- `list-databases`: recherche des bases Notion (option `query`, `limit`).
- `query-database`: requete Notion `databases.query` avec `filterJson`/`sortsJson` (JSON brut) et `pageSize`.
- `read-page`: Markdown complet d une page par `pageId`.
- `create-page`: cree une page dans une base ou en sous-page (`parentId`, `parentType`, `title`, `propertiesJson`, `content`). `titleProperty` par defaut = `Name` ou `NOTION_TITLE_PROPERTY`.
- `update-page`: met a jour des proprietes (`propertiesJson`), archive optionnellement, et peut ajouter du contenu (`appendContent`).
- `remember`: stocke une note dans `NOTION_MEMORY_DATABASE_ID` (ou `databaseId` fourni) pour l usage memoire des agents.

## Utilisation dans des clients/agents
- MCP HTTP: configurer le client pour envoyer des requetes MCP vers `POST /mcp` (Streamable HTTP). Endpoint sante: `GET /health`.
- MCP stdio: lancer `npm run start:stdio` et connecter le client MCP via stdin/stdout.
- Les outils/resources sont declares avec schemas Zod; un client MCP listTools/listResources permet de decouvrir les capacites sans code additionnel.

## Notes
- Le contenu Notion est rendu en Markdown simple pour un contexte rapide dans les prompts.
- Les appels utilisent la pagination Notion jusqu a 100 elements max par requete.
- Garder le token Notion dans `.env` (non versionne); verifier que l integration Notion dispose des droits lecture/ecriture sur les bases cible.
