import { Router } from 'express';
import { postEvalActors } from '../controllers/eval.controller.js';
import { requireEvalAccess } from '../middleware/evalAccess.js';
import { validate } from '../middleware/validate.js';
import { provisionEvalActorsSchema } from '../validators/eval.validator.js';

const router = Router();

router.post('/actors', requireEvalAccess, validate(provisionEvalActorsSchema), postEvalActors);

export default router;
