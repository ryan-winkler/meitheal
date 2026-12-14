/**
 * HA Domain — Barrel Export
 * @domain ha
 * @bounded-context integration
 */
export { getHAConnection, getHAConfiguration, getHAConnectionStatus, getHAConfig, getHABaseUrl, closeHAConnection, getIngressEntry, onHAConnectionStatus, haRestFetch } from "./ha-connection"
export type { HAConnectionState } from "./ha-connection"
export { initEntitySubscription, waitForInitialEntityHydration, getEntityCacheDiagnostics, getAllEntities, getEntity, getEntitiesByDomain, getCalendarEntities, getTodoEntities, onEntityChange, stopEntitySubscription, resetEntityConnection } from "./ha-entities"
export type { SlimHassEntity } from "./ha-entities"
export { initHAIntegrations, clearGrocyStartupRetry } from "./ha-startup"
export { listCalendarEvents, createCalendarEvent, dispatchCalendarEvent, calendarCreationAvailable, getCalendarEntityFeatures, CalendarFeature, addTodoItem, getTodoItems, updateTodoItem, removeTodoItem, removeTodoCompletedItems, moveTodoItem, subscribeTodoItems, sendNotification, callHAService } from "./ha-services"
export type { CalendarEvent, TodoItem, HAServiceOperationOptions } from "./ha-services"
export { fireHAEvent, emitTaskCreated, emitTaskUpdated, emitTaskCompleted, emitTaskDeleted, emitTaskOverdue, emitAreaUpdated, emitCalendarSynced, emitCalendarEventCreated } from "./ha-events"
export type { MeithealEventType, MeithealTaskEventData, MeithealAreaEventData, MeithealCalendarEventData } from "./ha-events"
export { readCurrentHARole, verifyCurrentHAAdministrator, verifyCurrentHAParticipant } from "./current-admin"
export { getCachedHAUserName, getCurrentHAUserRoster, listHAUserDirectory, listHAUsers } from "./ha-users"
export type { MeithealUser } from "./ha-users"
export { CalendarWriteRefused, calendarFeatures, calendarSnapshot, writeCalendarEvent } from "./calendar-events"
export { plannerWeather } from "./planner-weather"
export { visiblePresence } from "./today-presence"
