import 'dotenv/config';
import { Client as NotionClient } from '@notionhq/client';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import * as z from 'zod/v4';

const notionToken = process.env.NOTION_TOKEN || process.env.NOTION_API_KEY;
if (!notionToken) {
  console.error('Missing NOTION_TOKEN (or NOTION_API_KEY) in environment.');
  process.exit(1);
}

const notion = new NotionClient({ auth: notionToken });
const DEFAULT_TITLE_PROPERTY = process.env.NOTION_TITLE_PROPERTY || 'Name';
const DEFAULT_PAGE_SIZE = Number.parseInt(process.env.NOTION_DEFAULT_PAGE_SIZE ?? '20', 10) || 20;
const MEMORY_DATABASE_ID = process.env.NOTION_MEMORY_DATABASE_ID;
const MAX_BLOCK_DEPTH = Number.parseInt(process.env.NOTION_MAX_DEPTH ?? '2', 10) || 2;
const PORT = Number.parseInt(process.env.PORT ?? '8800', 10);

const safePageSize = (value, fallback = DEFAULT_PAGE_SIZE) => {
  const size = Number.parseInt(String(value ?? fallback), 10);
  return Number.isInteger(size) && size > 0 ? Math.min(size, 100) : fallback;
};

const plainText = (richText = []) => richText.map(part => part.plain_text ?? '').join('');

const escapePipes = value => value.replace(/\|/g, '\\|');

const parseJsonField = (value, label) => {
  if (!value) return undefined;
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new McpError(ErrorCode.InvalidParams, `${label} must be valid JSON.`);
  }
};

const notionUrlFromId = id => `https://www.notion.so/${id.replace(/-/g, '')}`;

const findTitle = page => {
  const titleProperty = Object.values(page.properties || {}).find(
    property => property?.type === 'title'
  );
  const text = titleProperty?.title ? plainText(titleProperty.title) : '';
  return text?.trim() || page.id;
};

const formatPropertyValue = property => {
  if (!property) return '';
  switch (property.type) {
    case 'title':
      return plainText(property.title);
    case 'rich_text':
      return plainText(property.rich_text);
    case 'number':
      return property.number?.toString() ?? '';
    case 'select':
      return property.select?.name ?? '';
    case 'multi_select':
      return property.multi_select?.map(item => item.name).join(', ') ?? '';
    case 'date':
      return [property.date?.start, property.date?.end].filter(Boolean).join(' -> ');
    case 'status':
      return property.status?.name ?? '';
    case 'checkbox':
      return property.checkbox ? '[x]' : '[ ]';
    case 'url':
      return property.url ?? '';
    case 'email':
      return property.email ?? '';
    case 'phone_number':
      return property.phone_number ?? '';
    case 'people':
      return property.people?.map(person => person.name || person.id).join(', ') ?? '';
    case 'files':
      return property.files
        ?.map(file => file.name || file.file?.url || file.external?.url)
        .join(', ') ?? '';
    case 'relation':
      return property.relation?.map(rel => rel.id).join(', ') ?? '';
    case 'formula':
      return property.formula?.string ?? property.formula?.number?.toString() ?? '';
    default:
      return '';
  }
};

const buildBlocksFromContent = content => {
  if (!content || !content.trim()) return [];
  return content.split('\n').map(line => {
    const text = line.trim();
    if (!text) {
      return {
        object: 'block',
        type: 'paragraph',
        paragraph: { rich_text: [{ text: { content: '' } }] }
      };
    }
    if (text.startsWith('### ')) {
      return {
        object: 'block',
        type: 'heading_3',
        heading_3: { rich_text: [{ text: { content: text.replace(/^###\s*/, '') } }] }
      };
    }
    if (text.startsWith('## ')) {
      return {
        object: 'block',
        type: 'heading_2',
        heading_2: { rich_text: [{ text: { content: text.replace(/^##\s*/, '') } }] }
      };
    }
    if (text.startsWith('# ')) {
      return {
        object: 'block',
        type: 'heading_1',
        heading_1: { rich_text: [{ text: { content: text.replace(/^#\s*/, '') } }] }
      };
    }
    if (text.startsWith('- ')) {
      return {
        object: 'block',
        type: 'bulleted_list_item',
        bulleted_list_item: { rich_text: [{ text: { content: text.replace(/^\-\s*/, '') } }] }
      };
    }
    return {
      object: 'block',
      type: 'paragraph',
      paragraph: { rich_text: [{ text: { content: text } }] }
    };
  });
};

const blockText = block => {
  const richText =
    block[block.type]?.rich_text ||
    block.rich_text ||
    block[block.type]?.title ||
    block.title ||
    [];
  return plainText(richText);
};

const renderBlock = block => {
  const text = blockText(block);
  switch (block.type) {
    case 'heading_1':
      return `# ${text}`;
    case 'heading_2':
      return `## ${text}`;
    case 'heading_3':
      return `### ${text}`;
    case 'bulleted_list_item':
      return `- ${text}`;
    case 'numbered_list_item':
      return `1. ${text}`;
    case 'to_do':
      return `- [${block.to_do?.checked ? 'x' : ' '}] ${text}`;
    case 'quote':
      return `> ${text}`;
    case 'callout':
      return `> ${text}`;
    case 'code':
      return `\`\`\`${block.code?.language || ''}\n${text}\n\`\`\``;
    default:
      return text;
  }
};

const collectBlocks = async (blockId, depth = 0) => {
  const lines = [];
  let cursor;
  do {
    const response = await notion.blocks.children.list({
      block_id: blockId,
      page_size: 50,
      start_cursor: cursor
    });
    for (const block of response.results) {
      lines.push(`${'  '.repeat(depth)}${renderBlock(block)}`);
      if (block.has_children && depth < MAX_BLOCK_DEPTH) {
        const nested = await collectBlocks(block.id, depth + 1);
        lines.push(...nested);
      }
    }
    cursor = response.has_more ? response.next_cursor : null;
  } while (cursor);
  return lines;
};

const searchNotionObjects = async (type, query = '', limit = DEFAULT_PAGE_SIZE) => {
  const response = await notion.search({
    query: query || undefined,
    filter: { property: 'object', value: type },
    page_size: safePageSize(limit)
  });
  return response.results.filter(result => result.object === type);
};

const formatDatabaseRows = (pages, includeProperties) => {
  if (!pages.length) return '_Base vide (0 resultat)._';
  const propertyNames = includeProperties && pages[0] ? Object.keys(pages[0].properties || {}) : [];
  if (!propertyNames.length) return pages.map(page => `- ${findTitle(page)} (${page.id})`).join('\n');
  const header = `| ${propertyNames.map(escapePipes).join(' | ')} |`;
  const divider = `| ${propertyNames.map(() => '---').join(' | ')} |`;
  const rows = pages.map(page => {
    const values = propertyNames.map(name => escapePipes(formatPropertyValue(page.properties[name] || {})));
    return `| ${values.join(' | ')} |`;
  });
  return [header, divider, ...rows].join('\n');
};

const pageMarkdown = async pageId => {
  const page = await notion.pages.retrieve({ page_id: pageId });
  const properties = page.properties || {};
  const propertyLines = Object.entries(properties).map(
    ([name, property]) => `- **${name}**: ${formatPropertyValue(property)}`
  );
  const blocks = await collectBlocks(pageId);
  const lines = [
    `# ${findTitle(page)}`,
    '',
    `Lien Notion: ${notionUrlFromId(page.id)}`,
    '',
    '## Proprietes',
    propertyLines.join('\n') || '_Aucune propriete lisible._',
    '',
    '## Contenu',
    blocks.join('\n') || '_Aucun bloc._'
  ];
  return lines.join('\n');
};

const queryDatabaseMarkdown = async (databaseId, pageSize, filter, sorts) => {
  const response = await notion.databases.query({
    database_id: databaseId,
    page_size: safePageSize(pageSize),
    filter,
    sorts
  });
  return formatDatabaseRows(
    response.results,
    response.results.some(row => Object.keys(row.properties || {}).length > 0)
  );
};

const createPageInNotion = async ({ parentId, parentType, title, titleProperty, properties, content }) => {
  const propertiesPayload = { ...(properties || {}) };
  const titleKey = titleProperty || DEFAULT_TITLE_PROPERTY;
  if (!propertiesPayload[titleKey]) {
    propertiesPayload[titleKey] = { title: [{ text: { content: title } }] };
  }
  const parent =
    parentType === 'page'
      ? { page_id: parentId }
      : {
          database_id: parentId
        };
  const children = buildBlocksFromContent(content);
  return await notion.pages.create({
    parent,
    properties: propertiesPayload,
    children
  });
};

const updatePageInNotion = async ({ pageId, properties, archived }) => {
  return await notion.pages.update({
    page_id: pageId,
    properties,
    archived
  });
};

const appendContentToPage = async (pageId, content) => {
  const children = buildBlocksFromContent(content);
  if (!children.length) return;
  await notion.blocks.children.append({
    block_id: pageId,
    children
  });
};

const createServer = () => {
  const server = new McpServer(
    { name: 'notion-mcp', version: '0.1.0' },
    { capabilities: { logging: {} } }
  );

  const pageTemplate = new ResourceTemplate('notion://page/{pageId}', {
    list: async () => {
      const pages = await searchNotionObjects('page', '', 10);
      return {
        resources: pages.map(page => ({
          uri: `notion://page/${page.id}`,
          name: findTitle(page),
          description: 'Page Notion',
          mimeType: 'text/markdown'
        }))
      };
    },
    complete: {
      pageId: async value => {
        const pages = await searchNotionObjects('page', value, 5);
        return pages.map(page => page.id);
      }
    }
  });

  server.registerResource(
    'notion-page',
    pageTemplate,
    { description: 'Lecture de pages Notion', mimeType: 'text/markdown' },
    async (uri, variables) => {
      const markdown = await pageMarkdown(variables.pageId);
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: 'text/markdown',
            text: markdown
          }
        ]
      };
    }
  );

  const databaseTemplate = new ResourceTemplate('notion://database/{databaseId}', {
    list: async () => {
      const databases = await searchNotionObjects('database', '', 10);
      return {
        resources: databases.map(database => ({
          uri: `notion://database/${database.id}`,
          name: plainText(database.title) || database.id,
          description: 'Base de donnees Notion',
          mimeType: 'text/markdown'
        }))
      };
    },
    complete: {
      databaseId: async value => {
        const databases = await searchNotionObjects('database', value, 5);
        return databases.map(database => database.id);
      }
    }
  });

  server.registerResource(
    'notion-database',
    databaseTemplate,
    { description: 'Lecture condensee de bases Notion', mimeType: 'text/markdown' },
    async (uri, variables) => {
      const markdown = await queryDatabaseMarkdown(variables.databaseId, 10);
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: 'text/markdown',
            text: markdown
          }
        ]
      };
    }
  );

  server.registerTool(
    'list-databases',
    {
      description: 'Recherche les bases de donnees Notion accessibles.',
      inputSchema: {
        query: z.string().describe('Filtre plein texte').optional(),
        limit: z.number().int().min(1).max(100).default(10)
      }
    },
    async ({ query, limit }) => {
      const databases = await searchNotionObjects('database', query || '', limit);
      const lines =
        databases.length === 0
          ? '_Aucune base trouvee._'
          : databases.map(db => `- ${plainText(db.title) || db.id} (${db.id})`).join('\n');
      return {
        content: [
          {
            type: 'text',
            text: lines
          }
        ]
      };
    }
  );

  server.registerTool(
    'query-database',
    {
      description: 'Interroge une base Notion et renvoie les lignes en Markdown.',
      inputSchema: {
        databaseId: z.string().describe('ID de la base Notion'),
        filterJson: z.string().describe('Filtre Notion en JSON (optionnel)').optional(),
        sortsJson: z.string().describe('Tri Notion en JSON (optionnel)').optional(),
        pageSize: z.number().int().min(1).max(100).default(20)
      }
    },
    async ({ databaseId, filterJson, sortsJson, pageSize }) => {
      const filter = parseJsonField(filterJson, 'filterJson');
      const sorts = parseJsonField(sortsJson, 'sortsJson');
      const markdown = await queryDatabaseMarkdown(databaseId, pageSize, filter, sorts);
      return {
        content: [
          {
            type: 'text',
            text: markdown
          }
        ]
      };
    }
  );

  server.registerTool(
    'read-page',
    {
      description: 'Recupere le contenu complet dune page Notion.',
      inputSchema: {
        pageId: z.string().describe('ID de la page Notion')
      }
    },
    async ({ pageId }) => {
      const markdown = await pageMarkdown(pageId);
      return {
        content: [
          {
            type: 'text',
            text: markdown
          }
        ]
      };
    }
  );

  server.registerTool(
    'create-page',
    {
      description: 'Cree une nouvelle page Notion (dans une base ou sous-page).',
      inputSchema: {
        parentId: z.string().describe('ID de la base ou de la page parent'),
        parentType: z.enum(['database', 'page']).default('database'),
        title: z.string().describe('Titre principal'),
        titleProperty: z.string().describe('Nom du champ titre').optional(),
        propertiesJson: z.string().describe('Autres proprietes JSON Notion').optional(),
        content: z.string().describe('Contenu en texte/Markdown simple').optional()
      }
    },
    async ({ parentId, parentType, title, titleProperty, propertiesJson, content }) => {
      const properties = parseJsonField(propertiesJson, 'propertiesJson') || {};
      const page = await createPageInNotion({
        parentId,
        parentType,
        title,
        titleProperty,
        properties,
        content
      });
      return {
        content: [
          {
            type: 'text',
            text: `Page creee (${page.id}) : ${notionUrlFromId(page.id)}`
          }
        ]
      };
    }
  );

  server.registerTool(
    'update-page',
    {
      description: 'Met a jour les proprietes dune page et peut ajouter du contenu.',
      inputSchema: {
        pageId: z.string().describe('ID de page Notion'),
        propertiesJson: z.string().describe('Proprietes JSON a mettre a jour').optional(),
        archived: z.boolean().describe('Archiver la page').optional(),
        appendContent: z.string().describe('Texte/Markdown a ajouter en fin de page').optional()
      }
    },
    async ({ pageId, propertiesJson, archived, appendContent }) => {
      const properties = parseJsonField(propertiesJson, 'propertiesJson') || {};
      if (Object.keys(properties).length || typeof archived !== 'undefined') {
        await updatePageInNotion({ pageId, properties, archived });
      }
      if (appendContent) {
        await appendContentToPage(pageId, appendContent);
      }
      return {
        content: [
          {
            type: 'text',
            text: `Page ${pageId} mise a jour.`
          }
        ]
      };
    }
  );

  server.registerTool(
    'remember',
    {
      description:
        'Stocke une note structuree dans une base memoire (NOTION_MEMORY_DATABASE_ID ou databaseId fourni).',
      inputSchema: {
        title: z.string().describe('Titre ou resume de la note'),
        content: z.string().describe('Contenu ou contexte a memoriser'),
        databaseId: z.string().describe('Base cible, sinon NOTION_MEMORY_DATABASE_ID').optional(),
        propertiesJson: z.string().describe('Proprietes supplementaires JSON').optional()
      }
    },
    async ({ title, content, databaseId, propertiesJson }) => {
      const targetDb = databaseId || MEMORY_DATABASE_ID;
      if (!targetDb) {
        throw new McpError(
          ErrorCode.InvalidParams,
          'Fournir databaseId ou definir NOTION_MEMORY_DATABASE_ID.'
        );
      }
      const properties = parseJsonField(propertiesJson, 'propertiesJson') || {};
      const page = await createPageInNotion({
        parentId: targetDb,
        parentType: 'database',
        title,
        properties,
        content
      });
      return {
        content: [
          {
            type: 'text',
            text: `Note ajoutee dans ${targetDb} : ${notionUrlFromId(page.id)}`
          }
        ]
      };
    }
  );

  return server;
};

const startHttpServer = () => {
  const app = createMcpExpressApp();
  app.get('/health', (_req, res) => res.json({ ok: true }));

  app.post('/mcp', async (req, res) => {
    const server = createServer();
    try {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on('close', () => {
        transport.close();
        server.close();
      });
    } catch (error) {
      console.error('Erreur MCP HTTP', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: 'Erreur interne du serveur'
          },
          id: null
        });
      }
    }
  });

  app.listen(PORT, error => {
    if (error) {
      console.error('Impossible de demarrer le serveur HTTP MCP', error);
      process.exit(1);
    }
    console.log(`MCP Notion pret en HTTP sur le port ${PORT} (endpoint POST /mcp).`);
  });
};

const startStdioServer = async () => {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.log('MCP Notion pret sur stdio (mode CLI/agent local).');
};

const mode = (process.argv[2] || process.env.MCP_TRANSPORT || 'http').toLowerCase();
if (mode === 'stdio') {
  startStdioServer().catch(error => {
    console.error('Erreur MCP stdio', error);
    process.exit(1);
  });
} else {
  startHttpServer();
}
