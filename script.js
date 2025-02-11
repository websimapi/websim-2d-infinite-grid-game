// The game uses persistent records to store chunks and player positions.
// It also polls the comments API to interpret movement commands.

// Create a connection to the Websim multiplayer service.
const room = new WebsimSocket();

let currentUser = null;        // Current logged-in user details.
let currentCharacter = null;   // Persistent record for current user's game character.
let processedCommentIds = new Set(); // To ensure commands are processed only once.
let lastCommentCursor = null;  // For paginating through comment commands.

const CHUNK_SIZE = 200;        // Size of each procedurally generated chunk (in pixels).
const MOVE_STEP = 50;          // Amount by which a move command shifts the position.

const gameCharacters = {};     // Stores all game character records keyed by username.
const chunkCache = {};         // Cache for chunk records keyed as "cx,cy".

// Get references to DOM elements.
const canvas = document.getElementById('game-canvas');
const ctx = canvas.getContext('2d');
const characterContainer = document.getElementById('character-container');

// Resize canvas to fill viewport.
function resizeCanvas() {
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
}
resizeCanvas();
window.addEventListener('resize', resizeCanvas);

/* Audio setup: Controls background music playback. */
function setupAudio() {
  const music = document.getElementById('background-music');
  const muteButton = document.getElementById('mute-button');
  const startButton = document.getElementById('start-button');
  let isPlaying = false;

  startButton.addEventListener('click', () => {
    if (!isPlaying) {
      music.play();
      isPlaying = true;
      startButton.textContent = 'Playing...';
      startButton.disabled = true;
    }
  });

  muteButton.addEventListener('click', () => {
    if (music.muted) {
      music.muted = false;
      muteButton.textContent = '🔊';
    } else {
      music.muted = true;
      muteButton.textContent = '🔇';
    }
  });

  // Click anywhere to start music.
  document.addEventListener('click', () => {
    if (!isPlaying) {
      music.play();
      isPlaying = true;
      startButton.textContent = 'Playing...';
      startButton.disabled = true;
    }
  });

  music.addEventListener('canplaythrough', () => {
    startButton.disabled = false;
  });
}

/* Extract plain text from a DocumentNode structure.
   Traverses the 'children' recursively to join text content from inline nodes. */
function extractTextFromDocument(doc) {
  if (!doc || !doc.children || !Array.isArray(doc.children)) return "";
  let result = "";
  const traverse = (node) => {
    if (node.type === "text" && typeof node.text === "string") {
      result += node.text;
    } else if (node.children && Array.isArray(node.children)) {
      node.children.forEach(child => traverse(child));
    }
  };
  doc.children.forEach(child => traverse(child));
  return result;
}

/* Fetch the current project ID; used to poll comments for command processing. */
async function getCurrentProjectId() {
  const project = await window.websim.getCurrentProject();
  return project.id;
}

/* Fetch a page of comments from the project comments API. */
async function fetchCommentPage(projectId, cursor = null) {
  const params = new URLSearchParams();
  if (cursor) params.set('after', cursor);
  params.set('first', '100');
  
  const response = await fetch(`/api/v1/projects/${projectId}/comments?${params}`);
  const data = await response.json();
  return data.comments;
}

/* Process new comment commands.
   Processes comments from the current user and interprets movement commands. */
async function processCommentCommands(projectId) {
  try {
    const comments = await fetchCommentPage(projectId, lastCommentCursor);
    if (!comments || !comments.data) return;
    
    // Update pagination cursor.
    if (comments.meta && comments.meta.end_cursor) {
      lastCommentCursor = comments.meta.end_cursor;
    }
    
    for (const { comment } of comments.data) {
      if (!comment.id || processedCommentIds.has(comment.id)) continue;
      processedCommentIds.add(comment.id);
      
      if (comment.author && comment.author.username === currentUser.username) {
        // Extract command text from raw content or from structured DocumentNode.
        const rawText = comment.raw_content;
        const contentText = extractTextFromDocument(comment.content);
        const text = rawText || contentText || "";
        const lowerText = text.toLowerCase();
        if (lowerText.includes('move up')) {
          await updateMovement(currentUser.username, 'up');
        } else if (lowerText.includes('move down')) {
          await updateMovement(currentUser.username, 'down');
        } else if (lowerText.includes('move left')) {
          await updateMovement(currentUser.username, 'left');
        } else if (lowerText.includes('move right')) {
          await updateMovement(currentUser.username, 'right');
        }
      }
    }
  } catch (error) {
    console.error("Error processing comment commands:", error);
  }
}

/* Update the current user's movement based on the command.
   This function updates the persistent game_character record for the current user. */
async function updateMovement(username, direction) {
  // Only update if the command's author is the current user.
  if (username !== currentUser.username) return;
  
  let newX = currentCharacter.x;
  let newY = currentCharacter.y;
  
  if (direction === 'up') newY -= MOVE_STEP;
  if (direction === 'down') newY += MOVE_STEP;
  if (direction === 'left') newX -= MOVE_STEP;
  if (direction === 'right') newX += MOVE_STEP;
  
  try {
    await room.collection('game_character').update(currentCharacter.id, {
      x: newX,
      y: newY
    });
    currentCharacter.x = newX;
    currentCharacter.y = newY;
  } catch (error) {
    console.error("Error updating movement:", error);
  }
}

/* Ensure that the current user has a game_character record.
   If none exists, create one with a default position (0,0). */
async function getOrCreateGameCharacter() {
  const collection = room.collection('game_character');
  const existing = collection.filter({ username: currentUser.username }).getList();
  if (existing && existing.length > 0) {
    currentCharacter = existing[0];
  } else {
    currentCharacter = await collection.create({
      username: currentUser.username,
      x: 0,
      y: 0
    });
  }
}

/* Subscribe to persistent changes in the game_character collection.
   All characters’ positions are updated live from the database. */
function subscribeGameCharacters() {
  room.collection('game_character').subscribe(records => {
    records.forEach(record => {
      gameCharacters[record.username] = record;
    });
    updateCharacterDOM();
  });
}

/* Update the on-screen DOM representation of game characters.
   Characters are positioned relative to the camera which is centered on the current user. */
function updateCharacterDOM() {
  // Clear and rebuild the container contents.
  characterContainer.innerHTML = "";
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const camX = currentCharacter ? currentCharacter.x : 0;
  const camY = currentCharacter ? currentCharacter.y : 0;
  
  Object.values(gameCharacters).forEach(character => {
    const screenX = (character.x - camX) + viewportWidth / 2;
    const screenY = (character.y - camY) + viewportHeight / 2;
    
    const charElem = document.createElement('div');
    charElem.className = 'character';
    
    const img = document.createElement('img');
    img.src = `https://images.websim.ai/avatar/${character.username}`;
    img.alt = character.username;
    img.className = 'character-avatar';
    
    const label = document.createElement('span');
    label.textContent = `@${character.username}`;
    label.className = 'character-label';
    
    // Position element absolutely within the flex container.
    charElem.style.position = 'absolute';
    // Center the avatar (96px wide) by offsetting half its width.
    charElem.style.left = `${screenX - 48}px`;
    charElem.style.top = `${screenY - 48}px`;
    
    if (character.username === currentUser.username) {
      charElem.classList.add('current-player');
    }
    
    charElem.appendChild(img);
    charElem.appendChild(label);
    characterContainer.appendChild(charElem);
  });
}

/* For a given chunk coordinate (cx, cy), check persistence.
   If a chunk record does not exist, create it with a procedurally determined color.
   The result is cached locally. */
async function getOrCreateChunk(cx, cy, color) {
  const key = `${cx},${cy}`;
  if (chunkCache[key]) {
    return chunkCache[key];
  }
  const collection = room.collection('game_chunk');
  const existing = await collection.filter({ chunkX: cx, chunkY: cy }).getList();
  if (existing && existing.length > 0) {
    chunkCache[key] = existing[0];
    return existing[0];
  } else {
    const chunk = await collection.create({
      chunkX: cx,
      chunkY: cy,
      color: color
    });
    chunkCache[key] = chunk;
    return chunk;
  }
}

/* Compute a deterministic color for a chunk based on its coordinates.
   This function produces similar results across all clients. */
function getChunkColor(cx, cy) {
  const seed = Math.abs(cx * 31 + cy * 17) % 360;
  return `hsl(${seed}, 50%, 80%)`;
}

/* Render the grid background on the canvas.
   The grid is generated using the current player's position as the camera center. */
async function renderGrid() {
  const viewportWidth = canvas.width;
  const viewportHeight = canvas.height;
  const camX = currentCharacter ? currentCharacter.x : 0;
  const camY = currentCharacter ? currentCharacter.y : 0;
  
  const left = camX - viewportWidth / 2;
  const right = camX + viewportWidth / 2;
  const top = camY - viewportHeight / 2;
  const bottom = camY + viewportHeight / 2;
  
  const startChunkX = Math.floor(left / CHUNK_SIZE);
  const endChunkX = Math.floor(right / CHUNK_SIZE);
  const startChunkY = Math.floor(top / CHUNK_SIZE);
  const endChunkY = Math.floor(bottom / CHUNK_SIZE);
  
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  
  for (let cx = startChunkX; cx <= endChunkX; cx++) {
    for (let cy = startChunkY; cy <= endChunkY; cy++) {
      const color = getChunkColor(cx, cy);
      // Fire-and-forget persistence management.
      getOrCreateChunk(cx, cy, color);
      
      const worldX = cx * CHUNK_SIZE;
      const worldY = cy * CHUNK_SIZE;
      
      const screenX = (worldX - camX) + viewportWidth / 2;
      const screenY = (worldY - camY) + viewportHeight / 2;
      
      ctx.fillStyle = color;
      ctx.fillRect(screenX, screenY, CHUNK_SIZE, CHUNK_SIZE);
      
      ctx.strokeStyle = '#ccc';
      ctx.strokeRect(screenX, screenY, CHUNK_SIZE, CHUNK_SIZE);
    }
  }
}

/* The main game loop: renders the grid and updates character positions continuously. */
function gameLoop() {
  renderGrid();
  updateCharacterDOM();
  requestAnimationFrame(gameLoop);
}

/* Initialize the game.
   This function connects to the multiplayer service, ensures the player's character exists,
   subscribes to game state changes, and polls for comment commands. */
async function init() {
  try {
    currentUser = await window.websim.getCreatedBy();
    const projectId = await getCurrentProjectId();
    
    setupAudio();
    
    await getOrCreateGameCharacter();
    
    subscribeGameCharacters();
    
    // Start the continuous render loop.
    gameLoop();
    
    // Poll for new comment commands every 3 seconds.
    setInterval(() => {
      processCommentCommands(projectId);
    }, 3000);
    
  } catch (error) {
    console.error('Error initializing game:', error);
  }
}

init();