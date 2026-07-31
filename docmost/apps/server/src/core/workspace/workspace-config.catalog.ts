export type WorkspaceConfigCategory = 'AI and search' | 'Email';

export type WorkspaceConfigDefinition = {
  key: string;
  label: string;
  description: string;
  category: WorkspaceConfigCategory;
  secret: boolean;
  input: 'text' | 'password' | 'number' | 'boolean' | 'select';
  options?: string[];
};

export const WORKSPACE_CONFIG_CATALOG: readonly WorkspaceConfigDefinition[] = [
  {
    key: 'OPENAI_API_KEY',
    label: 'OpenAI API key',
    description: 'Used for OpenAI chat and embeddings.',
    category: 'AI and search',
    secret: true,
    input: 'password',
  },
  {
    key: 'COHERE_API_KEY',
    label: 'Cohere rerank key',
    description: 'Used by the Cohere reranker.',
    category: 'AI and search',
    secret: true,
    input: 'password',
  },
  {
    key: 'EMBEDDER_MODEL',
    label: 'Embedding model',
    description: 'Model used to create RAG embeddings.',
    category: 'AI and search',
    secret: false,
    input: 'text',
  },
  {
    key: 'LLM_MODEL',
    label: 'RAG LLM model',
    description: 'Model used by the RAG service for answers.',
    category: 'AI and search',
    secret: false,
    input: 'text',
  },
  {
    key: 'RERANKER_BACKEND',
    label: 'Reranker backend',
    description: 'Reranking provider.',
    category: 'AI and search',
    secret: false,
    input: 'select',
    options: ['cohere'],
  },
  {
    key: 'TOP_K_RERANK',
    label: 'Rerank result count',
    description: 'Number of candidates retained after reranking.',
    category: 'AI and search',
    secret: false,
    input: 'number',
  },
  {
    key: 'MAIL_DRIVER',
    label: 'Mail driver',
    description: 'Email delivery provider.',
    category: 'Email',
    secret: false,
    input: 'select',
    options: ['smtp', 'log'],
  },
  {
    key: 'MAIL_FROM_ADDRESS',
    label: 'From address',
    description: 'Default sender email address.',
    category: 'Email',
    secret: false,
    input: 'text',
  },
  {
    key: 'MAIL_FROM_NAME',
    label: 'From name',
    description: 'Default sender display name.',
    category: 'Email',
    secret: false,
    input: 'text',
  },
  {
    key: 'SMTP_HOST',
    label: 'SMTP host',
    description: 'SMTP server hostname.',
    category: 'Email',
    secret: false,
    input: 'text',
  },
  {
    key: 'SMTP_PORT',
    label: 'SMTP port',
    description: 'SMTP server port.',
    category: 'Email',
    secret: false,
    input: 'number',
  },
  {
    key: 'SMTP_SECURE',
    label: 'SMTP secure',
    description: 'Use implicit TLS for SMTP.',
    category: 'Email',
    secret: false,
    input: 'boolean',
  },
  {
    key: 'SMTP_IGNORETLS',
    label: 'SMTP ignore TLS',
    description: 'Disable STARTTLS. Use only for trusted local relays.',
    category: 'Email',
    secret: false,
    input: 'boolean',
  },
  {
    key: 'SMTP_USERNAME',
    label: 'SMTP username',
    description: 'SMTP authentication username.',
    category: 'Email',
    secret: false,
    input: 'text',
  },
  {
    key: 'SMTP_PASSWORD',
    label: 'SMTP password',
    description: 'SMTP authentication password.',
    category: 'Email',
    secret: true,
    input: 'password',
  },
] as const;

export const WORKSPACE_CONFIG_BY_KEY = new Map(
  WORKSPACE_CONFIG_CATALOG.map((definition) => [definition.key, definition]),
);
