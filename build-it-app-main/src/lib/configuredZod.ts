import { z } from "zod";

// Configure before client or server schemas are constructed, including under strict CSP.
z.config({ jitless: true });

export { z };
