import { STATUS_CODES } from 'node:http';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);

const STYLE = `
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 60rem; margin: 0 auto; padding: 1.5rem; color: #1f2328; background: #fff; }
  h2 { margin-top: 2.5rem; }
  a { color: #b3261e; }
  code, pre { font: 14px/1.45 ui-monospace, Consolas, monospace; }
  pre { overflow-x: auto; padding: .75rem; background: #f4f4f5; border-radius: 6px; }
  details { border: 1px solid #d4d4d8; border-radius: 6px; margin: .5rem 0; padding: .6rem .9rem; }
  summary { cursor: pointer; overflow-wrap: anywhere; }
  summary b { display: inline-block; min-width: 3.5rem; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; vertical-align: top; padding: .3rem .8rem .3rem 0; border-bottom: 1px solid #e4e4e7; }
`;

const block = (value) => `<pre>${escape(JSON.stringify(value, null, 2))}</pre>`;

function renderParameters(parameters) {
  if (parameters.length === 0) return '';
  const rows = parameters.map(({ name, in: place, required, schema, description }) => {
    const { type, format, enum: values, default: fallback } = schema;
    const notes = [
      values?.join(', ') ?? format ?? type,
      fallback === undefined ? null : `default ${fallback}`,
      description,
    ].filter(Boolean);
    return `<tr><td><code>${escape(name)}</code></td><td>${place}${required ? ', required' : ''}</td><td>${escape(notes.join('; '))}</td></tr>`;
  });
  return `<h4>Parameters</h4><table>${rows.join('')}</table>`;
}

function renderResponses(responses, shared) {
  const rows = Object.entries(responses).map(([status, response]) => {
    const { description } = response.$ref ? shared[response.$ref.split('/').pop()] : response;
    return `<tr><td>${status} ${STATUS_CODES[status]}</td><td>${escape(description)}</td></tr>`;
  });
  const success = Object.entries(responses).find(([status]) => status < 300)[1];
  const bodies = Object.entries(success.content).map(
    ([type, { schema }]) => `<h4>Success, <code>${type}</code></h4>${block(schema)}`,
  );
  return `<h4>Responses</h4><table>${rows.join('')}</table>${bodies.join('')}`;
}

function renderOperation(method, path, operation, shared) {
  const body = operation.requestBody?.content['application/json'].schema;
  return `<details><summary><b>${method.toUpperCase()}</b> <code>${escape(path)}</code> ${escape(operation.summary)}</summary>
${operation.description ? `<p>${escape(operation.description)}</p>` : ''}
<p>${operation.security.length > 0 ? 'Needs <code>Authorization: Bearer &lt;token&gt;</code>.' : 'Needs no access token.'}</p>
${renderParameters(operation.parameters)}
${body ? `<h4>JSON body${operation.requestBody.required ? '' : ' (optional)'}</h4>${block(body)}` : ''}
${renderResponses(operation.responses, shared)}</details>`;
}

/** The OpenAPI document as one HTML page, without scripts or anything from another server. */
export function renderDocsPage({ info, paths, components }) {
  const sections = new Map();
  for (const [path, operations] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(operations)) {
      const [tag] = operation.tags;
      if (!sections.has(tag)) sections.set(tag, []);
      sections.get(tag).push(renderOperation(method, path, operation, components.responses));
    }
  }
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(info.title)}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>${escape(info.title)}</h1>
<p>${escape(info.description)}</p>
<p>The same as an OpenAPI 3.1 document, for Swagger or Postman: <a href="/docs/openapi.json">/docs/openapi.json</a></p>
${[...sections].map(([tag, items]) => `<h2>${escape(tag)}</h2>\n${items.join('\n')}`).join('\n')}
</body>
</html>
`;
}
