// Optional, disposable test drive. Never accepts a user vault or credentials.
import { atlasDemo } from "./test/atlas.js";

const demo = await atlasDemo();
try {
  console.log("Atlas returns · temporary demo on this computer only");
  console.log("Server endpoint", demo.url);
  console.log("Sam · read only", demo.keys.READER);
  console.log("Dev · propose for review", demo.keys.FIELD);
  console.log("Li · contribute directly", demo.keys.OPS);
  console.log('Search for "Atlas" and open "Atlas returns".');
  console.log("Press Enter or Ctrl+C to stop and remove the demo vault.");
  await new Promise<void>((resolve) => {
    const finish = () => {
      process.stdin.pause();
      process.stdin.off("data", finish).off("end", finish);
      process.off("SIGINT", finish).off("SIGTERM", finish);
      resolve();
    };
    process.once("SIGINT", finish).once("SIGTERM", finish);
    process.stdin.once("data", finish).once("end", finish);
  });
} finally {
  await demo.close();
}
