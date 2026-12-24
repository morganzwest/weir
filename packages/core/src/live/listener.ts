// The api's LISTEN connection for the live hub (BUILD_PLAN §3.5). Apps reach the database only
// through core (CONVENTIONS §2), so core hands out the db package's listener unchanged.
export {
  createNotificationListener,
  type NotificationListener,
  type NotificationListenerOptions,
} from '@weir/db';
