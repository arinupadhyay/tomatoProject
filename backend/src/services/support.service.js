import { AppError } from '../utils/AppError.js';
import { classifyIntent } from '../utils/supportIntent.js';
import { composeWithAi } from './supportAi.service.js';
import { createSupportTools } from './supportTools.service.js';
import {
  describeAccount,
  describeOrderFacts,
  loadOrderContext,
  loadRecentOrders,
  findMeantOrderId,
  planAnswers,
  selectFacts,
} from './supportFacts.service.js';

export const ANSWER_SOURCE = Object.freeze({ AI: 'AI', DETERMINISTIC: 'DETERMINISTIC' });

/** Passes on refusals and "unavailable" as they are, and hides the details of anything else. */
async function readVerifiedData(load) {
  try {
    return await load();
  } catch (err) {
    if (err instanceof AppError && [403, 404, 503].includes(err.statusCode)) {
      throw err;
    }
    console.error(`[Support] Order data could not be read: ${err?.code || err?.name || 'Error'}`);
    throw new AppError(
      "We can't check your order right now. Please try again shortly.",
      503,
      'SUPPORT_DATA_UNAVAILABLE',
    );
  }
}

function composeDeterministically({ message, plans, tools }) {
  const intent = classifyIntent(message);
  const statementIds = plans[intent];
  tools.callFor(statementIds);
  return { intent, statementIds, answer: statementIds.map((id) => tools.statements[id]).join(' ') };
}

/** POST /api/support/ask. Only reads; nothing here can change an order, payment or delivery. */
export async function askSupport({ message, orderId = null, auth }) {
  const { context, recentOrders } = await readVerifiedData(async () => {
    const meantOrderId =
      orderId ?? (await findMeantOrderId({ intent: classifyIntent(message), auth }));
    return meantOrderId
      ? { context: await loadOrderContext({ orderId: meantOrderId, auth }), recentOrders: null }
      : { context: null, recentOrders: await loadRecentOrders({ auth }) };
  });
  const statements = context ? describeOrderFacts(context) : describeAccount(recentOrders);
  const plans = planAnswers(statements, context);

  const createTools = () =>
    createSupportTools({ statements, plans, hasOrder: Boolean(context) });
  let tools = createTools();
  const aiAnswer = await composeWithAi({ message, plans, tools });
  if (!aiAnswer) tools = createTools(); // leaves out what a rejected or late AI reply looked up
  const { intent, statementIds, answer } =
    aiAnswer ?? composeDeterministically({ message, plans, tools });

  const needsOrder = statementIds.includes('CLARIFY_ORDER');
  return {
    intent,
    answer,
    source: aiAnswer ? ANSWER_SOURCE.AI : ANSWER_SOURCE.DETERMINISTIC,
    toolCalls: tools.calledTools,
    needsClarification: needsOrder || statementIds.includes('CLARIFY_QUESTION'),
    order: context && {
      orderId: context.order.id,
      orderNumber: context.order.orderNumber,
      status: context.order.status,
    },
    facts: context ? selectFacts(context, statementIds) : {},
    recentOrders: needsOrder ? recentOrders : [],
    answeredAt: new Date().toISOString(),
  };
}
