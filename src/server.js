import "dotenv/config";
import { app } from "./app.js";
import { finalizeDailyReports } from "./services/dailyReports.js";

const finalize = () =>
  finalizeDailyReports().catch(() =>
    console.error(
      "Daily report finalization failed; will retry in one minute.",
    ),
  );
finalize();
setInterval(finalize, 60000).unref();

const port = process.env.PORT || 4000;
app.listen(port, "0.0.0.0", () =>
  console.log("Textile retail demo API listening on 0.0.0.0:" + port),
);
