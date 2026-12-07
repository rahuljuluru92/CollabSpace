/** Settings shared by the Playwright config and the tests. */
export const API_PORT = 3101;
export const WEB_PORT = 4173;
export const API_URL = `http://localhost:${API_PORT}`;
/** Lets the tests read the server's /metrics (MongoDB write counts). */
export const METRICS_TOKEN = "e2e-metrics-token-0123456789";
