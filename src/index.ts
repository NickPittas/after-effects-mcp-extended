import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { execSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { getAeBridgeDirectory } from "./ae-bridge-path.js";
import { z } from "zod";
import { fileURLToPath } from 'url';
import { AE_HARNESS_SYSTEM_PROMPT, AE_OPERATION_PARAMETER_GUIDE, AE_TEXT_ANIMATOR_GUIDE } from "./ae-harness-prompt.js";

// Create an MCP server
const server = new McpServer({
  name: "AfterEffectsServer",
  version: "1.10.17"
}, {
  instructions: AE_HARNESS_SYSTEM_PROMPT
});

// Keep legacy implementations available as internal reference code without
// exposing thirteen overlapping single-purpose tools to every CLI harness.
// The public MCP surface is intentionally the single `after-effects` tool.
const legacyTool = ((..._args: any[]): void => {}) as McpServer["tool"];

// ES Modules replacement for __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Define paths
const SCRIPTS_DIR = path.join(__dirname, "scripts");
const TEMP_DIR = path.join(__dirname, "temp");

// Get the correct directory for AE bridge files. Windows resolves the Known
// Folder MyDocuments; other platforms retain the conventional home/Documents path.
function getAETempDir(): string {
  const bridgeDir = getAeBridgeDirectory();
  // Ensure the directory exists
  if (!fs.existsSync(bridgeDir)) {
    fs.mkdirSync(bridgeDir, { recursive: true });
  }
  return bridgeDir;
}

function sleepSynchronous(milliseconds: number): void {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {}
}

function writeJsonFileAtomic(filePath: string, value: unknown): void {
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(value, null, 2), "utf8");
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      fs.renameSync(temporaryPath, filePath);
      return;
    } catch (error) {
      lastError = error;
      try { fs.unlinkSync(filePath); } catch {}
      try {
        fs.renameSync(temporaryPath, filePath);
        return;
      } catch (retryError) {
        lastError = retryError;
      }
      sleepSynchronous(10);
    }
  }
  try { fs.unlinkSync(temporaryPath); } catch {}
  throw lastError instanceof Error ? lastError : new Error(`Unable to atomically write ${filePath}`);
}

// Headless CLI execution has been removed. All interactions are routed through the Bridge panel.

// Helper function to read results from After Effects temp file
function readResultsFromTempFile(): string {
  try {
    const tempFilePath = path.join(getAETempDir(), 'ae_mcp_result.json');
    
    // Add debugging info
    console.error(`Checking for results at: ${tempFilePath}`);
    
    if (fs.existsSync(tempFilePath)) {
      // Get file stats to check modification time
      const stats = fs.statSync(tempFilePath);
      console.error(`Result file exists, last modified: ${stats.mtime.toISOString()}`);
      
      const content = fs.readFileSync(tempFilePath, 'utf8');
      console.error(`Result file content length: ${content.length} bytes`);
      
      // If the result file is older than 30 seconds, warn the user
      const thirtySecondsAgo = new Date(Date.now() - 30 * 1000);
      if (stats.mtime < thirtySecondsAgo) {
        console.error(`WARNING: Result file is older than 30 seconds. After Effects may not be updating results.`);
        return JSON.stringify({ 
          warning: "Result file appears to be stale (not recently updated).",
          message: "This could indicate After Effects is not properly writing results or the MCP Bridge Auto panel isn't running.",
          lastModified: stats.mtime.toISOString(),
          originalContent: content
        });
      }
      
      return content;
    } else {
      console.error(`Result file not found at: ${tempFilePath}`);
      return JSON.stringify({ error: "No results file found. Please run a script in After Effects first." });
    }
  } catch (error) {
    console.error("Error reading results file:", error);
    return JSON.stringify({ error: `Failed to read results: ${String(error)}` });
  }
}

// Helper to wait for a fresh result produced by a specific command
async function waitForBridgeResult(expectedCommand?: string, expectedCommandId?: string, timeoutMs: number = 5000, pollMs: number = 250): Promise<string> {
  const start = Date.now();
  const resultPath = path.join(getAETempDir(), 'ae_mcp_result.json');
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(resultPath)) {
      try {
        const content = fs.readFileSync(resultPath, 'utf8');
        if (content && content.length > 0) {
          try {
            const parsed = JSON.parse(content);
            if (
              (expectedCommandId && parsed._commandId === expectedCommandId && parsed.status !== "waiting") ||
              (!expectedCommandId && (
                !expectedCommand ||
                parsed._commandExecuted === expectedCommand ||
                (parsed.status && parsed.status !== "waiting")
              ))
            ) {
              return content;
            }
          } catch {
            // not JSON yet; continue polling
          }
        }
      } catch {
        // transient read error; continue polling
      }
    }
    await new Promise(r => setTimeout(r, pollMs));
  }
  return JSON.stringify({ error: `Timed out waiting for bridge result${expectedCommand ? ` for command '${expectedCommand}'` : ''}.` });
}

// Helper function to write command to file
function createBridgeCommandId(): string {
  return `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}`;
}

function getChatOwnerPid(): number | undefined {
  const ownerPid = Number(process.env.AE_MCP_CHAT_OWNER_PID);
  return Number.isSafeInteger(ownerPid) && ownerPid > 0 ? ownerPid : undefined;
}

function writeCommandFile(command: string, args: Record<string, any> = {}, commandId?: string, timeoutMs?: number): string {
  try {
    const commandFile = path.join(getAETempDir(), 'ae_command.json');
    let bridgeInstanceId: string | null = null;
    try {
      const heartbeat = JSON.parse(fs.readFileSync(path.join(getAETempDir(), "ae_bridge_status.json"), "utf8"));
      bridgeInstanceId = heartbeat.instanceId || null;
    } catch {}
    const chatOwnerPid = getChatOwnerPid();
    const commandData = {
      command,
      id: commandId || createBridgeCommandId(),
      args,
      ...(chatOwnerPid === undefined ? {} : { chatOwnerPid }),
      bridgeInstanceId,
      timeoutMs: timeoutMs || null,
      timestamp: new Date().toISOString(),
      status: "pending"  // pending, running, completed, error
    };
    writeJsonFileAtomic(commandFile, commandData);
    console.error(`Command "${command}" written to ${commandFile}`);
    return commandData.id;
  } catch (error) {
    console.error("Error writing command file:", error);
    throw error;
  }
}

// Helper function to clear the results file to avoid stale cache
function clearResultsFile(commandId?: string): void {
  try {
    const resultFile = path.join(getAETempDir(), 'ae_mcp_result.json');
    
    // Write a placeholder message to indicate the file is being reset
    const resetData = {
      status: "waiting",
      _commandId: commandId || null,
      message: "Waiting for new result from After Effects...",
      timestamp: new Date().toISOString()
    };
    
    writeJsonFileAtomic(resultFile, resetData);
    console.error(`Results file cleared at ${resultFile}`);
  } catch (error) {
    console.error("Error clearing results file:", error);
  }
}

async function acquireBridgeLock(timeoutMs: number): Promise<() => void> {
  const lockPath = path.join(getAETempDir(), "ae_command.lock");
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const descriptor = fs.openSync(lockPath, "wx");
      fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
      fs.closeSync(descriptor);
      return () => {
        try {
          const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          if (Number(lock.pid) === process.pid) fs.unlinkSync(lockPath);
        } catch {}
      };
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        const ownerPid = Number(lock.pid);
        let ownerAlive = ownerPid > 0;
        try { if (ownerAlive) process.kill(ownerPid, 0); } catch { ownerAlive = false; }
        if (!ownerAlive) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        try {
          const age = Date.now() - fs.statSync(lockPath).mtimeMs;
          if (age > 30000) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {}
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
  throw new Error("Another After Effects command is still in progress.");
}

function assertBridgeAvailable(maxAgeMs: number = 30000): void {
  const statusPath = path.join(getAETempDir(), "ae_bridge_status.json");
  try {
    const status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    const updatedAt = typeof status.updatedAt === "number" ? status.updatedAt : Date.parse(String(status.updatedAt || ""));
    if (!Number.isFinite(updatedAt) || Date.now() - updatedAt > maxAgeMs) throw new Error("heartbeat is stale");
    if (status.autoRun === false || status.state === "paused") throw new Error("Auto-run is disabled");
    if (!["starting", "checking", "ready"].includes(String(status.state || ""))) throw new Error(`state is '${status.state || "unknown"}'`);
  } catch (error) {
    throw new Error(`After Effects bridge is unavailable (${error instanceof Error ? error.message : String(error)}). Keep After Effects MCP Chat open with Auto-run enabled in its Bridge tab, or use the optional legacy MCP Bridge panel.`);
  }
}

// Add a resource to expose project compositions
server.resource(
  "compositions",
  "aftereffects://compositions",
  async (uri) => {
    const releaseBridge = await acquireBridgeLock(10000);
    let result: string;
    try {
      const commandId = createBridgeCommandId();
      clearResultsFile(commandId);
      writeCommandFile("listCompositions", {}, commandId);
      result = await waitForBridgeResult("listCompositions", commandId, 6000, 250);
    } finally {
      releaseBridge();
    }

    return {
      contents: [{
        uri: uri.href,
        mimeType: "application/json",
        text: result
      }]
    };
  }
);

// Add a tool for running read-only scripts
legacyTool(
  "run-script",
  "Run a read-only script in After Effects",
  {
    script: z.string().describe("Name of the predefined script to run"),
    parameters: z.record(z.string(), z.unknown()).optional().describe("Optional parameters for the script")
  },
  async ({ script, parameters = {} }) => {
    // Validate that script is safe (only allow predefined scripts)
    const allowedScripts = [
      "listCompositions", 
      "getProjectInfo", 
      "getLayerInfo", 
      "createComposition",
      "createTextLayer",
      "createShapeLayer",
      "createSolidLayer",
      "setLayerProperties",
      "setLayerKeyframe",
      "setLayerExpression",
      "applyEffect",
      "applyEffectTemplate",
      "test-animation",
      "bridgeTestEffects",
      "createCamera",
      "batchSetLayerProperties",
      "setCompositionProperties",
      "duplicateLayer",
      "deleteLayer",
      "setLayerMask"
      ,"createTextAnimator",
      "aeCommand"
    ];
    
    if (!allowedScripts.includes(script)) {
      return {
        content: [
          {
            type: "text",
            text: `Error: Script "${script}" is not allowed. Allowed scripts are: ${allowedScripts.join(", ")}`
          }
        ],
        isError: true
      };
    }

    try {
      // Clear any stale result data
      clearResultsFile();
      
      // Write command to file for After Effects to pick up
      writeCommandFile(script, parameters);
      
      return {
        content: [
          {
            type: "text",
            text: `Command to run "${script}" has been queued.\n` +
                  `Please keep "After Effects MCP Chat" open with Auto-run enabled in its Bridge tab (or use the optional legacy bridge).\n` +
                  `Use the "get-results" tool after a few seconds to check for results.`
          }
        ]
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Error queuing command: ${String(error)}`
          }
        ],
        isError: true
      };
    }
  }
);

legacyTool(
  "create-text-animator",
  "Create an After Effects Text Animator with one or more animator properties and an animated range selector.",
  {
    compIndex: z.number().int().positive().describe("1-based index of the target composition in the project panel."),
    layerIndex: z.number().int().positive().describe("1-based index of the target layer within the composition."),
    animatorName: z.string().optional().describe("Optional name for the text animator."),
    properties: z.array(z.object({
      property: z.enum([
        "anchorPoint", "position", "scale", "rotation", "opacity", "skew", "skewAxis",
        "tracking", "fillColor", "fillHue", "fillSaturation", "fillBrightness", "fillOpacity",
        "strokeColor", "strokeHue", "strokeSaturation", "strokeBrightness", "strokeOpacity",
        "strokeWidth", "blur", "characterOffset", "characterValue", "raw"
      ]).describe("Friendly animator property name, or 'raw' with matchName."),
      value: z.unknown().describe("Static animator-property value."),
      matchName: z.string().optional().describe("After Effects match name; required when property is 'raw'.")
    })).min(1),
    selector: z.object({
      basedOn: z.enum(["characters", "charactersExcludingSpaces", "words", "lines"]).optional(),
      mode: z.enum(["start", "end", "offset"]).default("start"),
      from: z.number().default(0),
      to: z.number().default(100),
      start: z.number().default(0),
      end: z.number().default(100),
      offset: z.number().default(0),
      startTimeInSeconds: z.number().nonnegative().default(0),
      durationInFrames: z.number().int().positive(),
      smoothness: z.number().min(0).max(100).default(0),
      easeHigh: z.number().min(-100).max(100).optional(),
      easeLow: z.number().min(-100).max(100).optional(),
      randomizeOrder: z.boolean().optional()
    })
  },
  async (parameters) => {
    try {
      writeCommandFile("createTextAnimator", parameters);
      return {
        content: [{
          type: "text",
          text: `Command to create a text animator on layer ${parameters.layerIndex} in comp ${parameters.compIndex} has been queued.\nUse the "get-results" tool after a few seconds to check for confirmation.`
        }]
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: `Error queuing create-text-animator command: ${String(error)}` }],
        isError: true
      };
    }
  }
);

// Add a tool to get the results from the last script execution
legacyTool(
  "get-results",
  "Get results from the last script executed in After Effects",
  {},
  async () => {
    try {
      const result = readResultsFromTempFile();
      return {
        content: [
          {
            type: "text",
            text: result
          }
        ]
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Error getting results: ${String(error)}`
          }
        ],
        isError: true
      };
    }
  }
);

// Add prompts for common After Effects tasks
server.prompt(
  "list-compositions",
  "List compositions in the current After Effects project",
  () => {
    return {
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: "Please list all compositions in the current After Effects project."
        }
      }]
    };
  }
);

server.prompt(
  "analyze-composition",
  {
    compositionName: z.string().describe("Name of the composition to analyze")
  },
  (args) => {
    return {
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `Please analyze the composition named "${args.compositionName}" in the current After Effects project. Provide details about its duration, frame rate, resolution, and layers.`
        }
      }]
    };
  }
);

// Add a prompt for creating compositions
server.prompt(
  "create-composition",
  "Create a new composition with specified settings",
  () => {
    return {
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `Please create a new composition with custom settings. You can specify parameters like name, width, height, frame rate, etc.`
        }
      }]
    };
  }
);

// Add a tool to provide help and instructions
legacyTool(
  "get-help",
  "Get help on using the After Effects MCP integration",
  {},
  async () => {
    return {
      content: [
        {
          type: "text",
          text: `# After Effects MCP Integration Help

To use this integration with After Effects, follow these steps:

 1. **Install the scripts in After Effects**
   - Run \`node install-bridge.js\` with administrator privileges
   - This copies the necessary scripts to your After Effects installation

2. **Open After Effects**
   - Launch Adobe After Effects 
   - Open a project that you want to work with

3. **Open the MCP Bridge Auto panel**
   - In After Effects, go to Window > mcp-bridge-auto.jsx
   - The panel will automatically check for commands every few seconds

4. **Run scripts through MCP**
   - Use the \`run-script\` tool to queue a command
   - The Auto panel will detect and run the command automatically
   - Results will be saved to a temp file

5. **Get results through MCP**
   - After a command is executed, use the \`get-results\` tool
   - This will retrieve the results from After Effects

Available scripts:
- getProjectInfo: Information about the current project
- listCompositions: List all compositions in the project
- getLayerInfo: Information about layers in the active composition
- createComposition: Create a new composition
- createTextLayer: Create a new text layer
- createShapeLayer: Create a new shape layer
- createSolidLayer: Create a new solid layer
- setLayerProperties: Set properties for a layer
- setLayerKeyframe: Set a keyframe for a layer property
- setLayerExpression: Set an expression for a layer property
- applyEffect: Apply an effect to a layer
- applyEffectTemplate: Apply a predefined effect template to a layer

Effect Templates:
- gaussian-blur: Simple Gaussian blur effect
- directional-blur: Motion blur in a specific direction
- color-balance: Adjust hue, lightness, and saturation
- brightness-contrast: Basic brightness and contrast adjustment
- curves: Advanced color adjustment using curves
- glow: Add a glow effect to elements
- drop-shadow: Add a customizable drop shadow
- cinematic-look: Combination of effects for a cinematic appearance
- text-pop: Effects to make text stand out (glow and shadow)

Note: The auto-running panel can be left open in After Effects to continuously listen for commands from external applications.`
        }
      ]
    };
  }
);

// Add a tool specifically for creating compositions
legacyTool(
  "create-composition",
  "Create a new composition in After Effects with specified parameters",
  {
    name: z.string().describe("Name of the composition"),
    width: z.number().int().positive().describe("Width of the composition in pixels"),
    height: z.number().int().positive().describe("Height of the composition in pixels"),
    pixelAspect: z.number().positive().optional().describe("Pixel aspect ratio (default: 1.0)"),
    duration: z.number().positive().optional().describe("Duration in seconds (default: 10.0)"),
    frameRate: z.number().positive().optional().describe("Frame rate in frames per second (default: 30.0)"),
    backgroundColor: z.object({
      r: z.number().int().min(0).max(255),
      g: z.number().int().min(0).max(255),
      b: z.number().int().min(0).max(255)
    }).optional().describe("Background color of the composition (RGB values 0-255)")
  },
  async (params) => {
    try {
      // Write command to file for After Effects to pick up
      writeCommandFile("createComposition", params);
      
      return {
        content: [
          {
            type: "text",
            text: `Command to create composition "${params.name}" has been queued.\n` +
                  `Please keep "After Effects MCP Chat" open with Auto-run enabled in its Bridge tab (or use the optional legacy bridge).\n` +
                  `Use the "get-results" tool after a few seconds to check for results.`
          }
        ]
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Error queuing composition creation: ${String(error)}`
          }
        ],
        isError: true
      };
    }
  }
);

// --- BEGIN NEW TOOLS --- 

// Zod schema for common layer identification
const LayerIdentifierSchema = {
  compIndex: z.number().int().positive().describe("1-based index of the target composition in the project panel."),
  layerIndex: z.number().int().positive().describe("1-based index of the target layer within the composition.")
};

// Zod schema for keyframe value (more specific types might be needed depending on property)
// Using z.any() for flexibility, but can be refined (e.g., z.array(z.number()) for position/scale)
const KeyframeValueSchema = z.unknown().describe("The value for the keyframe (e.g., [x,y] for Position, [w,h] for Scale, angle for Rotation, percentage for Opacity)");

// Tool for setting a layer keyframe
legacyTool(
  "setLayerKeyframe", // Corresponds to the function name in ExtendScript
  "Set a keyframe for a specific layer property at a given time.",
  {
    ...LayerIdentifierSchema, // Reuse common identifiers
    propertyName: z.string().describe("Name of the property to keyframe (e.g., 'Position', 'Scale', 'Rotation', 'Opacity')."),
    timeInSeconds: z.number().describe("The time (in seconds) for the keyframe."),
    value: KeyframeValueSchema
  },
  async (parameters) => {
    try {
      // Queue the command for After Effects
      writeCommandFile("setLayerKeyframe", parameters);
      
      return {
        content: [
          {
            type: "text",
            text: `Command to set keyframe for "${parameters.propertyName}" on layer ${parameters.layerIndex} in comp ${parameters.compIndex} has been queued.\n` +
                  `Use the "get-results" tool after a few seconds to check for confirmation.`
          }
        ]
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Error queuing setLayerKeyframe command: ${String(error)}`
          }
        ],
        isError: true
      };
    }
  }
);

// Tool for setting a layer expression
legacyTool(
  "setLayerExpression", // Corresponds to the function name in ExtendScript
  "Set or remove an expression for a specific layer property.",
  {
    ...LayerIdentifierSchema, // Reuse common identifiers
    propertyName: z.string().describe("Name of the property to apply the expression to (e.g., 'Position', 'Scale', 'Rotation', 'Opacity')."),
    expressionString: z.string().describe("The JavaScript expression string. Provide an empty string (\"\") to remove the expression.")
  },
  async (parameters) => {
    try {
      // Queue the command for After Effects
      writeCommandFile("setLayerExpression", parameters);
      
      return {
        content: [
          {
            type: "text",
            text: `Command to set expression for "${parameters.propertyName}" on layer ${parameters.layerIndex} in comp ${parameters.compIndex} has been queued.\n` +
                  `Use the "get-results" tool after a few seconds to check for confirmation.`
          }
        ]
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Error queuing setLayerExpression command: ${String(error)}`
          }
        ],
        isError: true
      };
    }
  }
);

// --- END NEW TOOLS --- 

// --- BEGIN NEW TESTING TOOL --- 
// Add a special tool for directly testing the keyframe functionality
legacyTool(
  "test-animation",
  "Test animation functionality in After Effects",
  {
    operation: z.enum(["keyframe", "expression"]).describe("The animation operation to test"),
    compIndex: z.number().int().positive().describe("Composition index (usually 1)"),
    layerIndex: z.number().int().positive().describe("Layer index (usually 1)")
  },
  async (params) => {
    try {
      // Generate a unique timestamp
      const timestamp = new Date().getTime();
      const tempFile = path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), `ae_test_${timestamp}.jsx`);
      
      // Create a direct test script that doesn't rely on command files
      let scriptContent = "";
      if (params.operation === "keyframe") {
        scriptContent = `
          // Direct keyframe test script
          try {
            var comp = app.project.items[${params.compIndex}];
            var layer = comp.layers[${params.layerIndex}];
            var prop = layer.property("Transform").property("Opacity");
            var time = 1; // 1 second
            var value = 25; // 25% opacity
            
            // Set a keyframe
            prop.setValueAtTime(time, value);
            
            // Write direct result
            var resultFile = new File("${path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'ae_test_result.txt').replace(/\\/g, '\\\\')}");
            resultFile.open("w");
            resultFile.write("SUCCESS: Added keyframe at time " + time + " with value " + value);
            resultFile.close();
            
            // Visual feedback
            alert("Test successful: Added opacity keyframe at " + time + "s with value " + value + "%");
          } catch (e) {
            var errorFile = new File("${path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'ae_test_error.txt').replace(/\\/g, '\\\\')}");
            errorFile.open("w");
            errorFile.write("ERROR: " + e.toString());
            errorFile.close();
            
            alert("Test failed: " + e.toString());
          }
        `;
      } else if (params.operation === "expression") {
        scriptContent = `
          // Direct expression test script
          try {
            var comp = app.project.items[${params.compIndex}];
            var layer = comp.layers[${params.layerIndex}];
            var prop = layer.property("Transform").property("Position");
            var expression = "wiggle(3, 30)";
            
            // Set the expression
            prop.expression = expression;
            
            // Write direct result
            var resultFile = new File("${path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'ae_test_result.txt').replace(/\\/g, '\\\\')}");
            resultFile.open("w");
            resultFile.write("SUCCESS: Added expression: " + expression);
            resultFile.close();
            
            // Visual feedback
            alert("Test successful: Added position expression: " + expression);
          } catch (e) {
            var errorFile = new File("${path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'ae_test_error.txt').replace(/\\/g, '\\\\')}");
            errorFile.open("w");
            errorFile.write("ERROR: " + e.toString());
            errorFile.close();
            
            alert("Test failed: " + e.toString());
          }
        `;
      }
      
      // Write the script to a temp file
      fs.writeFileSync(tempFile, scriptContent);
      console.error(`Written test script to: ${tempFile}`);
      
      // Tell the user what to do
      return {
        content: [
          {
            type: "text",
            text: `I've created a direct test script for the ${params.operation} operation.

Please run this script manually in After Effects:
1. In After Effects, go to File > Scripts > Run Script File...
2. Navigate to: ${tempFile}
3. You should see an alert confirming the result.

This bypasses the MCP Bridge Auto panel and will directly modify the specified layer.`
          }
        ]
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Error creating test script: ${String(error)}`
          }
        ],
        isError: true
      };
    }
  }
);
// --- END NEW TESTING TOOL --- 

// --- BEGIN NEW EFFECTS TOOLS ---

// Add a tool for applying effects to layers
legacyTool(
  "apply-effect",
  "Apply an effect to a layer in After Effects",
  {
    compIndex: z.number().int().positive().describe("1-based index of the target composition in the project panel."),
    layerIndex: z.number().int().positive().describe("1-based index of the target layer within the composition."),
    effectName: z.string().optional().describe("Display name of the effect to apply (e.g., 'Gaussian Blur')."),
    effectMatchName: z.string().optional().describe("After Effects internal name for the effect (more reliable, e.g., 'ADBE Gaussian Blur 2')."),
    effectCategory: z.string().optional().describe("Optional category for filtering effects."),
    presetPath: z.string().optional().describe("Optional path to an effect preset file (.ffx)."),
    effectSettings: z.record(z.string(), z.unknown()).optional().describe("Optional parameters for the effect (e.g., { 'Blurriness': 25 }).")
  },
  async (parameters) => {
    try {
      // Queue the command for After Effects
      writeCommandFile("applyEffect", parameters);
      
      return {
        content: [
          {
            type: "text",
            text: `Command to apply effect to layer ${parameters.layerIndex} in composition ${parameters.compIndex} has been queued.\n` +
                  `Use the "get-results" tool after a few seconds to check for confirmation.`
          }
        ]
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Error queuing apply-effect command: ${String(error)}`
          }
        ],
        isError: true
      };
    }
  }
);

// Add a tool for applying effect templates
legacyTool(
  "apply-effect-template",
  "Apply a predefined effect template to a layer in After Effects",
  {
    compIndex: z.number().int().positive().describe("1-based index of the target composition in the project panel."),
    layerIndex: z.number().int().positive().describe("1-based index of the target layer within the composition."),
    templateName: z.enum([
      "gaussian-blur", 
      "directional-blur", 
      "color-balance", 
      "brightness-contrast",
      "curves",
      "glow",
      "drop-shadow",
      "cinematic-look",
      "text-pop"
    ]).describe("Name of the effect template to apply."),
    customSettings: z.record(z.string(), z.unknown()).optional().describe("Optional custom settings to override defaults.")
  },
  async (parameters) => {
    try {
      // Queue the command for After Effects
      writeCommandFile("applyEffectTemplate", parameters);
      
      return {
        content: [
          {
            type: "text",
            text: `Command to apply effect template '${parameters.templateName}' to layer ${parameters.layerIndex} in composition ${parameters.compIndex} has been queued.\n` +
                  `Use the "get-results" tool after a few seconds to check for confirmation.`
          }
        ]
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Error queuing apply-effect-template command: ${String(error)}`
          }
        ],
        isError: true
      };
    }
  }
);

// --- END NEW EFFECTS TOOLS ---

// Add direct MCP function for applying effects
legacyTool(
  "mcp_aftereffects_applyEffect",
  "Apply an effect to a layer in After Effects",
  {
    compIndex: z.number().int().positive().describe("1-based index of the target composition in the project panel."),
    layerIndex: z.number().int().positive().describe("1-based index of the target layer within the composition."),
    effectName: z.string().optional().describe("Display name of the effect to apply (e.g., 'Gaussian Blur')."),
    effectMatchName: z.string().optional().describe("After Effects internal name for the effect (more reliable, e.g., 'ADBE Gaussian Blur 2')."),
    effectSettings: z.record(z.string(), z.unknown()).optional().describe("Optional parameters for the effect (e.g., { 'Blurriness': 25 }).")
  },
  async (parameters) => {
    try {
      // Queue the command for After Effects
      writeCommandFile("applyEffect", parameters);
      
      // Wait a bit for After Effects to process the command
      await new Promise(resolve => setTimeout(resolve, 1000));
      
      // Get the results
      const result = readResultsFromTempFile();
      
      return {
        content: [
          {
            type: "text",
            text: result
          }
        ]
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Error applying effect: ${String(error)}`
          }
        ],
        isError: true
      };
    }
  }
);

// Add direct MCP function for applying effect templates
legacyTool(
  "mcp_aftereffects_applyEffectTemplate",
  "Apply a predefined effect template to a layer in After Effects",
  {
    compIndex: z.number().int().positive().describe("1-based index of the target composition in the project panel."),
    layerIndex: z.number().int().positive().describe("1-based index of the target layer within the composition."),
    templateName: z.enum([
      "gaussian-blur", 
      "directional-blur", 
      "color-balance", 
      "brightness-contrast",
      "curves",
      "glow",
      "drop-shadow",
      "cinematic-look",
      "text-pop"
    ]).describe("Name of the effect template to apply."),
    customSettings: z.record(z.string(), z.unknown()).optional().describe("Optional custom settings to override defaults.")
  },
  async (parameters) => {
    try {
      // Queue the command for After Effects
      writeCommandFile("applyEffectTemplate", parameters);
      
      // Wait a bit for After Effects to process the command
      await new Promise(resolve => setTimeout(resolve, 1000));
      
      // Get the results
      const result = readResultsFromTempFile();
      
      return {
        content: [
          {
            type: "text",
            text: result
          }
        ]
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Error applying effect template: ${String(error)}`
          }
        ],
        isError: true
      };
    }
  }
);

// Update help information to include the new effects tools
legacyTool(
  "mcp_aftereffects_get_effects_help",
  "Get help on using After Effects effects",
  {},
  async () => {
    return {
      content: [
        {
          type: "text",
          text: `# After Effects Effects Help

## Common Effect Match Names
These are internal names used by After Effects that can be used with the \`effectMatchName\` parameter:

### Blur & Sharpen
- Gaussian Blur: "ADBE Gaussian Blur 2"
- Camera Lens Blur: "ADBE Camera Lens Blur"
- Directional Blur: "ADBE Directional Blur"
- Radial Blur: "ADBE Radial Blur"
- Smart Blur: "ADBE Smart Blur"
- Unsharp Mask: "ADBE Unsharp Mask"

### Color Correction
- Brightness & Contrast: "ADBE Brightness & Contrast 2"
- Color Balance: "ADBE Color Balance (HLS)"
- Color Balance (RGB): "ADBE Pro Levels2"
- Curves: "ADBE CurvesCustom"
- Exposure: "ADBE Exposure2"
- Hue/Saturation: "ADBE HUE SATURATION"
- Levels: "ADBE Pro Levels2"
- Vibrance: "ADBE Vibrance"

### Stylistic
- Glow: "ADBE Glow"
- Drop Shadow: "ADBE Drop Shadow"
- Bevel Alpha: "ADBE Bevel Alpha"
- Noise: "ADBE Noise"
- Fractal Noise: "ADBE Fractal Noise"
- CC Particle World: "CC Particle World"
- CC Light Sweep: "CC Light Sweep"

## Effect Templates
The following predefined effect templates are available:

- \`gaussian-blur\`: Simple Gaussian blur effect
- \`directional-blur\`: Motion blur in a specific direction
- \`color-balance\`: Adjust hue, lightness, and saturation
- \`brightness-contrast\`: Basic brightness and contrast adjustment
- \`curves\`: Advanced color adjustment using curves
- \`glow\`: Add a glow effect to elements
- \`drop-shadow\`: Add a customizable drop shadow
- \`cinematic-look\`: Combination of effects for a cinematic appearance
- \`text-pop\`: Effects to make text stand out (glow and shadow)

## Example Usage
To apply a Gaussian blur effect:

\`\`\`json
{
  "compIndex": 1,
  "layerIndex": 1,
  "effectMatchName": "ADBE Gaussian Blur 2",
  "effectSettings": {
    "Blurriness": 25
  }
}
\`\`\`

To apply the "cinematic-look" template:

\`\`\`json
{
  "compIndex": 1,
  "layerIndex": 1,
  "templateName": "cinematic-look"
}
\`\`\`
`
        }
      ]
    };
  }
);

const afterEffectsOperationActions: Record<string, readonly string[]> = {
  inspect: ["get"],
  property: ["get", "set", "expression"],
  keyframe: ["get", "set", "update", "remove", "clear"],
  effect: ["get", "add", "update", "remove", "move"],
  mask: ["get", "add", "set", "update", "remove"],
  shape: ["get", "add", "set", "update", "remove", "move", "duplicate"],
  text: ["get", "add", "set", "update", "animator", "selector"],
  layer: ["get", "add", "update", "replaceSource", "duplicate", "remove", "move", "precompose", "setTrackMatte", "removeTrackMatte", "timeRemap"],
  composition: ["get", "create", "update", "duplicate", "remove"],
  project: ["get", "new", "open", "media", "getItem", "updateItem", "import", "relink", "reload", "interpret", "proxy", "dependencies", "manifest", "cleanup", "createFolder", "save", "queueRender"],
  render: ["get", "add", "templates", "queueInAME", "show", "render", "update", "duplicate", "remove", "addOutput", "getOutput", "updateOutput", "removeOutput", "applyTemplate", "saveTemplate"],
  frame: ["copy", "capture"],
  batch: ["run"],
};
const afterEffectsActionContract = Object.entries(afterEffectsOperationActions)
  .map(([operation, actions]) => `${operation}=${actions.join("|")}`)
  .join("; ");

function defaultCommandTimeout(operation: string, action: string, parameters: Record<string, unknown>): number {
  if (operation === "render" && action === "render") return 3600000;
  if (operation === "frame" && action === "capture") return 120000;
  if (operation === "inspect") return 60000;
  if (operation === "layer" && action === "replaceSource" && Array.isArray(parameters.replacements)) return 120000;
  return 30000;
}

// Rejects a bad batch before anything reaches After Effects, and returns the
// time the whole list may need.
function validateBatch(parameters: Record<string, unknown>): number {
  const commands = parameters.commands;
  if (!Array.isArray(commands) || !commands.length) throw new Error("batch/run requires a nonempty commands array.");
  if (commands.length > 50) throw new Error("batch/run accepts at most 50 commands.");
  return commands.reduce((total: number, command: any, index: number) => {
    const actions = command?.operation === "batch" ? undefined : afterEffectsOperationActions[command?.operation];
    if (!actions || !actions.includes(command.action)) {
      throw new Error(`Command ${index + 1}: unsupported operation/action '${command?.operation}/${command?.action}'.`);
    }
    return total + defaultCommandTimeout(command.operation, command.action, command.parameters || {});
  }, 0);
}

server.tool(
  "after-effects",
  `General After Effects control surface. Exact actions by operation: ${afterEffectsActionContract}. Composition creation uses action=create, never add. ${AE_OPERATION_PARAMETER_GUIDE} ${AE_TEXT_ANIMATOR_GUIDE}`,
  {
    operation: z.enum([
      "inspect",
      "property",
      "keyframe",
      "effect",
      "mask",
      "shape",
      "text",
      "layer",
      "composition",
      "project",
      "render",
      "frame",
      "batch"
    ]).describe("Capability area to use."),
    action: z.string().describe("Action permitted for the chosen operation. Composition uses create for creation; add is invalid for composition. Valid pairs are listed in the tool description."),
    parameters: z.record(z.string(), z.unknown()).optional().describe(
      `Operation-specific parameters. Select compositions with compId, compIndex, or compName; layers with layerIndex or layerName; project items with itemIndex, itemId, or itemName; properties with propertyPath arrays of names, match names, or 1-based indexes. composition/create accepts name, width, height, pixelAspect, duration, and frameRate; omitted creation values default to Composition, 1920x1080, square pixels, 10 seconds, and 25 fps. ${AE_OPERATION_PARAMETER_GUIDE}`
    )
  },
  async ({ operation, action, parameters = {} }) => {
    let releaseBridge: (() => void) | null = null;
    try {
      const allowedActions = afterEffectsOperationActions[operation];
      if (!allowedActions.includes(action)) {
        throw new Error(`Unsupported action '${action}' for operation '${operation}'. Valid actions: ${allowedActions.join(", ")}.`);
      }
      const requestedTimeout = Number(parameters.timeoutMs);
      const defaultTimeout = operation === "batch"
        ? validateBatch(parameters)
        : defaultCommandTimeout(operation, action, parameters);
      const timeoutMs = Math.min(3600000, Math.max(1000, Number.isFinite(requestedTimeout) ? requestedTimeout : defaultTimeout));
      assertBridgeAvailable();
      releaseBridge = await acquireBridgeLock(timeoutMs + 15000);
      const commandId = createBridgeCommandId();
      clearResultsFile(commandId);
      writeCommandFile("aeCommand", { ...parameters, operation, action }, commandId, timeoutMs);
      const result = await waitForBridgeResult("aeCommand", commandId, timeoutMs, 250);
      const content: any[] = [{ type: "text", text: result }];

      if (operation === "batch" || (operation === "frame" && action === "capture")) {
        try {
          const parsed = JSON.parse(result);
          const outputs = operation === "batch"
            ? (parsed?.data?.results ?? []).filter((entry: any) => entry.operation === "frame" && entry.status === "success")
            : parsed.status === "success" ? [parsed] : [];
          for (const output of outputs) {
            const imagePath = output?.data?.path ?? output?.path;
            if (imagePath && fs.existsSync(imagePath)) {
              content.push({
                type: "image",
                data: fs.readFileSync(imagePath).toString("base64"),
                mimeType: "image/png"
              });
            }
          }
        } catch {
          // Keep the structured text result if image loading fails.
        }
      }

      return { content };
    } catch (error) {
      return {
        content: [{ type: "text", text: `After Effects command failed: ${String(error)}` }],
        isError: true
      };
    } finally {
      if (releaseBridge) releaseBridge();
    }
  }
);

// Add a direct tool for our bridge test effects
legacyTool(
  "run-bridge-test",
  "Run the bridge test effects script to verify communication and apply test effects",
  {},
  async () => {
    try {
      // Clear any stale result data
      clearResultsFile();
      
      // Write command to file for After Effects to pick up
      writeCommandFile("bridgeTestEffects", {});
      
      return {
        content: [
          {
            type: "text",
            text: `Bridge test effects command has been queued.\n` +
                  `Please keep "After Effects MCP Chat" open with Auto-run enabled in its Bridge tab (or use the optional legacy bridge).\n` +
                  `Use the "get-results" tool after a few seconds to check for the test results.`
          }
        ]
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Error queuing bridge test command: ${String(error)}`
          }
        ],
        isError: true
      };
    }
  }
);

// Start the MCP server
async function main() {
  console.error("After Effects MCP Server starting...");
  console.error(`Scripts directory: ${SCRIPTS_DIR}`);
  console.error(`Temp directory: ${TEMP_DIR}`);
  
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("After Effects MCP Server running...");
}

main().catch(error => {
  console.error("Fatal error:", error);
  process.exit(1);
});
