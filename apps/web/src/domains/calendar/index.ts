/**
 * Calendar Domain — Barrel Export
 * @domain calendar
 * @bounded-context integration
 */
export {
  MAX_HA_CALENDAR_BINDINGS,
  startMultiCalendarSync,
  startCalendarSync,
  stopCalendarSync,
  syncFromHA,
  pushTaskToCalendar,
  buildCalendarDescription,
  deliverTaskToCalendar,
  calendarPushPreview,
  manualCalendarTargets, visibleCalendarDates,
  getCalendarSyncStatus,
  getCalendarSyncConfigs,
  getCalendarSyncConfig,
  startCalDAVSync,
  stopCalDAVSync,
  syncCalDAVEvents,
  isImportedCalendarTask,
  type CalendarSyncConfig,
  type CalendarSyncMode,
  type CalendarSyncStatusEntity,
  type TaskCalendarMeta
} from "./calendar-bridge"
export { CALENDAR_ENTITY_SETTINGS, configuredCalendarEntityIds } from "./resolve-calendar-entities"
export { serializeCalendarDelivery } from "./calendar-delivery"
export { calendarModeForEntity, decodeCalendarSetting, hasCalendarSyncOptOut, ticketDetailsEnabled } from "./calendar-policy"

export { calendarSyncResult } from "./calendar-sync-result"
export { testConnection, validateCalDAVUrl } from "./caldav-client"
export type { CalDAVOperationOptions } from "./caldav-client"
export {
  isHtmlDescription,
  stripHtmlTags,
  normalizeCalendarDescription,
  isMeithealOriginatedEvent,
  stripCalendarReminderWrappers,
} from "./calendar-event-identity"
export { refreshCalDAV, refreshHACalendars, readHACalendarPlan, isCalendarMode } from "./calendar-startup"
export { listApprovedProfile, openCalDAVBusyReader, readCalDAVProfile } from "./caldav-collections"
export { reviewCalendar, CalendarChanged } from "./calendar-review"
