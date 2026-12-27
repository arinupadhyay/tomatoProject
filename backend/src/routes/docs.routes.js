import { Router } from 'express';
import { openApiDocument } from '../docs/openapi.js';
import { renderDocsPage } from '../docs/page.js';

const page = renderDocsPage(openApiDocument);

const router = Router();

router.get('/', (req, res) => {
  res.type('html').send(page);
});
router.get('/openapi.json', (req, res) => {
  res.json(openApiDocument);
});

export default router;
