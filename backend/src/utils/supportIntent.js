export const SUPPORT_INTENT = Object.freeze({
  ORDER_STATUS: 'ORDER_STATUS',
  RIDER_LOCATION: 'RIDER_LOCATION',
  DELIVERY_DELAY: 'DELIVERY_DELAY',
  ETA: 'ETA',
  PAYMENT: 'PAYMENT',
  CANCELLATION: 'CANCELLATION',
  RESTAURANT_STATUS: 'RESTAURANT_STATUS',
  GENERAL_SUPPORT: 'GENERAL_SUPPORT',
  UNKNOWN: 'UNKNOWN',
});

// The first match wins, so the more specific subjects come first.
const RULES = [
  [SUPPORT_INTENT.PAYMENT, /\brefund/],
  [SUPPORT_INTENT.CANCELLATION, /\bcancel|\breject|\bdeclined by\b/],
  [
    SUPPORT_INTENT.PAYMENT,
    /\bpay|\bpaid\b|\bcharged?\b|\bmoney\b|\btransaction|\bdebited\b|\bdeducted\b|\bupi\b|\bcash\b|\bcard\b|\bwallet\b/,
  ],
  [
    SUPPORT_INTENT.DELIVERY_DELAY,
    /\blate\b|\bdelay|\boverdue\b|\b(so|too|this|very) long\b|\bslow\b|\bstill waiting\b|\b(hasn't|not|hasnt) (yet )?(arrived|come|reached)\b/,
  ],
  [
    SUPPORT_INTENT.RIDER_LOCATION,
    /\brider|\bdriver|\bcourier|\bdelivery (partner|person|agent|boy|guy|man|woman)|\blocation\b|\bgps\b|\bon the map\b/,
  ],
  [
    SUPPORT_INTENT.ETA,
    /\beta\b|\bwhen\b.*\b(arriv|reach|com(e|ing)\b|get\b|deliver|here\b)|\bhow (long|soon|much (time|longer))\b|\barrival\b|\bestimated\b|\bwhat time\b/,
  ],
  [SUPPORT_INTENT.RESTAURANT_STATUS, /\brestaurant|\bkitchen|\baccept|\bprepar|\bcook|\bchef/],
  [
    SUPPORT_INTENT.ORDER_STATUS,
    /\bwhere\b.*\b(order|food|meal|delivery|parcel)\b|\bstatus\b|\btrack|\border\b.*\b(update|progress|happen|doing)|\bhappen\w*\b.*\border\b|\bpicked up\b|\bdelivered\b/,
  ],
  [
    SUPPORT_INTENT.GENERAL_SUPPORT,
    /\bhelp|\bsupport\b|\bcontact\b|\bhuman\b|\bagent\b|^(hi|hello|hey)\b|\bthank|\bhow (do|can|to)\b|\bcomplain|\bmissing\b|\bwrong\b|\baddress\b/,
  ],
];

/** Keyword classification, used when no AI provider gives a usable answer. English only. */
export function classifyIntent(message) {
  const text = message.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim();
  return RULES.find(([, pattern]) => pattern.test(text))?.[0] ?? SUPPORT_INTENT.UNKNOWN;
}
