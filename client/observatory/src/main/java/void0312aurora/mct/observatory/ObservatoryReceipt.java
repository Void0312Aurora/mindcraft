package void0312aurora.mct.observatory;

import java.net.HttpURLConnection;

/** Capture on the client thread; the network worker only reads immutable strings. */
record ObservatoryReceipt(String runId, String agentCount, String sequence, String agentIds) {
   static ObservatoryReceipt capture(ObservatoryState state) {
      return new ObservatoryReceipt(state.runId, Integer.toString(state.traces.size()), Integer.toString(state.sequence), String.join(",", state.traces.keySet()));
   }

   void attach(HttpURLConnection connection) {
      connection.setRequestProperty("X-MCT-Observer", "observatory-client");
      connection.setRequestProperty("X-MCT-Applied-Run", runId);
      connection.setRequestProperty("X-MCT-Applied-Agents", agentCount);
      connection.setRequestProperty("X-MCT-Applied-Sequence", sequence);
      connection.setRequestProperty("X-MCT-Applied-Agent-Ids", agentIds);
   }
}
