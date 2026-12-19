/**
 * Copy a finished mask once so PIXI can batch adjacent scrolling fills.
 * The original sprite remains in use for unsupported textures and geometry.
 * @param {PIXI.TilingSprite} sprite
 * @param {PIXI.GraphicsGeometry | PIXI.smooth.SmoothGraphicsGeometry} geometry
 */
export function createFillMesh(sprite, geometry) {
	const { texture, tileScale } = sprite;
	const base = texture?.baseTexture;
	if (!PIXI.SimpleMesh || !texture?.valid || !base?.isPowerOfTwo || base.wrapMode !== PIXI.WRAP_MODES.REPEAT
		|| texture.trim || texture.rotate || texture.width !== base.width || texture.height !== base.height
		|| !tileScale.x || !tileScale.y || sprite.anchor.x || sprite.anchor.y || sprite.tileTransform.rotation) return;

	// Foundry replaces Graphics with SmoothGraphics. Its packed indices only
	// correspond to the raw points for fills without strokes or expanded edges.
	const points = geometry.points;
	const indices = "indices" in geometry ? geometry.indices : geometry.getIndex()?.data;
	if (!points?.length || points.length % 2 || points.length > 131070 || !indices?.length || indices.length % 3) return;
	if ("buildData" in geometry) {
		const { vertexSize, indexSize } = geometry.buildData;
		if (vertexSize * 2 !== points.length || indexSize !== indices.length
			|| geometry.graphicsData.some(part => part.fillAA || part.strokeLen)) return;
	}

	for (const index of indices) {
		if (!Number.isInteger(index) || index < 0 || index * 2 >= points.length) return;
	}

	// Keep the masked draw if the sprite rectangle would clip the shape.
	const { x, y, width, height } = sprite;
	const epsilon = 0.0001;
	for (let i = 0; i < points.length; i += 2) {
		if (!Number.isFinite(points[i]) || !Number.isFinite(points[i + 1])
			|| points[i] < x - epsilon || points[i] > x + width + epsilon
			|| points[i + 1] < y - epsilon || points[i + 1] > y + height + epsilon) return;
	}

	const mesh = new PIXI.SimpleMesh(texture, new Float32Array(points), new Float32Array(points.length), new Uint16Array(indices));
	mesh.name = "gaa-animated-fill";
	mesh.autoUpdate = false;
	mesh.roundPixels = false;
	mesh.eventMode = "none";
	return mesh;
}

/**
 * Follow the sprite's existing scroll phase, including its wrap and direction.
 * @param {PIXI.SimpleMesh} mesh
 * @param {PIXI.TilingSprite} sprite
 */
export function updateFillMesh(mesh, sprite) {
	const { vertices, uvBuffer } = mesh;
	const x = sprite.x + sprite.tilePosition.x;
	const y = sprite.y + sprite.tilePosition.y;
	const width = sprite.texture.width * sprite.tileScale.x;
	const height = sprite.texture.height * sprite.tileScale.y;
	for (let i = 0; i < vertices.length; i += 2) {
		uvBuffer.data[i] = (vertices[i] - x) / width;
		uvBuffer.data[i + 1] = (vertices[i + 1] - y) / height;
	}
	uvBuffer.update();
	mesh.tint = sprite.tint;
	mesh.alpha = sprite.alpha;
	mesh.blendMode = sprite.blendMode;
}
