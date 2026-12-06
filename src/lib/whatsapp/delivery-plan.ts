export const DELIVERY_TIME_ZONE = 'Asia/Karachi';
export const EMPTY_DELIVERY_PLAN: DeliveryPlan = { sendingNow: 0, pending: 0, undated: 0, days: [] };

export interface DeliveryPlan {
  sendingNow: number;
  pending: number;
  undated: number;
  days: { date: string; count: number; startsAt: string }[];
}
