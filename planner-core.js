(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.HayDayPlannerCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function normalizeIngredients(ingredients) {
    const totals = new Map();
    for (const ingredient of Array.isArray(ingredients) ? ingredients : []) {
      if (!ingredient || !ingredient.i) continue;
      const quantity = Math.max(1, Number.parseInt(ingredient.q, 10) || 1);
      totals.set(ingredient.i, (totals.get(ingredient.i) || 0) + quantity);
    }
    return Array.from(totals, ([i, q]) => ({ i, q }));
  }

  function positiveQuantity(value, fallback) {
    const quantity = Number(value);
    return Number.isFinite(quantity) && quantity > 0 ? quantity : fallback;
  }

  function targetQuantity(value) {
    const quantity = Number.parseInt(value, 10);
    return Number.isFinite(quantity) ? Math.max(0, quantity) : 1;
  }

  function estimateProductionWorkload(candidates, options) {
    const settings = options && typeof options === "object" ? options : {};
    const batchOutputs = settings.batchOutputs && typeof settings.batchOutputs === "object"
      ? settings.batchOutputs
      : {};
    let batches = 0;
    let seconds = 0;
    let longestBatchSeconds = 0;
    for (const candidate of Array.isArray(candidates) ? candidates : []) {
      if (!candidate || typeof candidate !== "object") continue;
      const outputPerBatch = Math.max(1, Number.parseInt(batchOutputs[candidate.id], 10) || 1);
      const shortage = Number(candidate.shortage);
      const requestedBatches = Number(candidate.neededBatches);
      const batchCount = Number.isFinite(requestedBatches) && requestedBatches >= 0
        ? Math.ceil(requestedBatches)
        : Number.isFinite(shortage) && shortage > 0
          ? Math.ceil(shortage / outputPerBatch)
          : 0;
      const requestedTime = Number(candidate.time == null ? candidate.t : candidate.time);
      const batchSeconds = Number.isFinite(requestedTime) ? Math.max(0, requestedTime) : 0;
      batches += batchCount;
      seconds += batchCount * batchSeconds;
      if (batchCount) longestBatchSeconds = Math.max(longestBatchSeconds, batchSeconds);
    }
    // This is single-machine work, not a completion forecast. Queue slots do
    // not run batches in parallel; machine counts and occupied queues are unknown.
    return { batches, seconds, longestBatchSeconds };
  }

  function allocateEvenInventory(ids, capacity) {
    const itemIds = Array.from(
      new Set(
        (Array.isArray(ids) ? ids : [])
          .map((id) => String(id || "").trim())
          .filter(Boolean),
      ),
    );
    const totalCapacity = Math.max(0, Number.parseInt(capacity, 10) || 0);
    const quantities = {};
    if (!itemIds.length) {
      return { quantities, total: 0, itemCount: 0, min: 0, max: 0 };
    }
    const base = Math.floor(totalCapacity / itemIds.length);
    const remainder = totalCapacity % itemIds.length;
    itemIds.forEach((id, index) => {
      quantities[id] = base + (index < remainder ? 1 : 0);
    });
    return {
      quantities,
      total: totalCapacity,
      itemCount: itemIds.length,
      min: base,
      max: base + (remainder ? 1 : 0),
    };
  }

  function relationTarget(relation) {
    if (!relation || typeof relation !== "object") return "";
    return String(relation.i || relation.to || relation.id || "").trim();
  }

  function makeRelationEdge(from, relation, origin) {
    const to = relationTarget(relation);
    if (!to) return null;
    const quantity = Math.max(
      1,
      Number.parseInt(relation.q == null ? relation.quantity : relation.q, 10) || 1,
    );
    return {
      ...relation,
      from,
      to,
      i: to,
      q: quantity,
      quantity,
      origin,
    };
  }

  function canonicalCycle(path) {
    const ids = path.slice(0, -1);
    if (!ids.length) return { key: "", ids: [], path: [] };
    let best = ids;
    let bestKey = ids.join("\u0000");
    for (let index = 1; index < ids.length; index += 1) {
      const rotated = ids.slice(index).concat(ids.slice(0, index));
      const key = rotated.join("\u0000");
      if (key < bestKey) {
        best = rotated;
        bestKey = key;
      }
    }
    return { key: bestKey, ids: best, path: best.concat(best[0]) };
  }

  function analyzeProductionNetwork(items, options) {
    const itemList = Array.isArray(items) ? items : [];
    const settings = options && typeof options === "object" ? options : {};
    const relationsById =
      settings.relationsById && typeof settings.relationsById === "object"
        ? settings.relationsById
        : {};
    const requestedExternalIds =
      settings.externalIds instanceof Set
        ? Array.from(settings.externalIds)
        : Array.isArray(settings.externalIds)
          ? settings.externalIds
          : [];
    const externalSet = new Set(requestedExternalIds.map((id) => String(id)));
    const itemsById = Object.create(null);
    const itemOrder = [];

    for (const item of itemList) {
      if (!item || !item.id) continue;
      const id = String(item.id);
      if (!Object.prototype.hasOwnProperty.call(itemsById, id)) itemOrder.push(id);
      itemsById[id] = {
        ...item,
        id,
        ing: Array.isArray(item.ing) ? item.ing.map((ingredient) => ({ ...ingredient })) : [],
      };
    }

    const ingredientsById = Object.create(null);
    const dependentsById = Object.create(null);
    const edges = [];
    for (const id of itemOrder) {
      ingredientsById[id] = [];
      dependentsById[id] = [];
    }

    function appendRelations(from, relations, origin) {
      for (const relation of Array.isArray(relations) ? relations : []) {
        const edge = makeRelationEdge(from, relation, origin);
        if (!edge) continue;
        edges.push(edge);
        ingredientsById[from].push(edge);
        if (!dependentsById[edge.to]) dependentsById[edge.to] = [];
        dependentsById[edge.to].push(edge);
      }
    }

    for (const id of itemOrder) {
      appendRelations(id, itemsById[id].ing, "recipe");
      // Default acquisition sources fill an absent recipe; they must not add
      // extra inputs to a recipe the player has explicitly supplied.
      if (!normalizeIngredients(itemsById[id].ing).length) {
        appendRelations(id, relationsById[id], "overlay");
      }
    }

    const unknownIngredients = [];
    const unknownOrder = [];
    const seenUnknown = new Set();
    for (const edge of edges) {
      if (Object.prototype.hasOwnProperty.call(itemsById, edge.to)) continue;
      unknownIngredients.push({
        from: edge.from,
        id: edge.to,
        quantity: edge.q,
        edge,
      });
      if (!seenUnknown.has(edge.to)) {
        seenUnknown.add(edge.to);
        unknownOrder.push(edge.to);
        ingredientsById[edge.to] = [];
      }
    }

    const cycles = [];
    const seenCycles = new Set();
    const cycleIds = new Set();
    const visitState = Object.create(null);
    const stack = [];
    const stackIndexes = new Map();

    function visit(id) {
      visitState[id] = 1;
      stackIndexes.set(id, stack.length);
      stack.push(id);
      for (const edge of ingredientsById[id] || []) {
        if (!Object.prototype.hasOwnProperty.call(itemsById, edge.to)) continue;
        if (!visitState[edge.to]) {
          visit(edge.to);
        } else if (visitState[edge.to] === 1) {
          const cycleStart = stackIndexes.get(edge.to);
          const found = canonicalCycle(stack.slice(cycleStart).concat(edge.to));
          if (!seenCycles.has(found.key)) {
            seenCycles.add(found.key);
            cycles.push({ ids: found.ids, path: found.path });
          }
          found.ids.forEach((cycleId) => cycleIds.add(cycleId));
        }
      }
      stack.pop();
      stackIndexes.delete(id);
      visitState[id] = 2;
    }

    for (const id of itemOrder) {
      if (!visitState[id]) visit(id);
    }

    // DFS back-edge paths are useful warning examples, but they do not cover
    // every member of overlapping cycles. Strongly connected components give
    // complete node flags without enumerating exponentially many cycle paths.
    let componentIndex = 0;
    const componentIndexes = Object.create(null);
    const lowLinks = Object.create(null);
    const componentStack = [];
    const onComponentStack = new Set();
    function markCycleComponent(id) {
      componentIndexes[id] = componentIndex;
      lowLinks[id] = componentIndex;
      componentIndex += 1;
      componentStack.push(id);
      onComponentStack.add(id);
      for (const edge of ingredientsById[id] || []) {
        if (!Object.prototype.hasOwnProperty.call(itemsById, edge.to)) continue;
        if (!Object.prototype.hasOwnProperty.call(componentIndexes, edge.to)) {
          markCycleComponent(edge.to);
          lowLinks[id] = Math.min(lowLinks[id], lowLinks[edge.to]);
        } else if (onComponentStack.has(edge.to)) {
          lowLinks[id] = Math.min(lowLinks[id], componentIndexes[edge.to]);
        }
      }
      if (lowLinks[id] !== componentIndexes[id]) return;
      const component = [];
      let current;
      do {
        current = componentStack.pop();
        onComponentStack.delete(current);
        component.push(current);
      } while (current !== id);
      if (component.length > 1 || (ingredientsById[id] || []).some((edge) => edge.to === id)) {
        component.forEach((cycleId) => cycleIds.add(cycleId));
      }
    }
    for (const id of itemOrder) {
      if (!Object.prototype.hasOwnProperty.call(componentIndexes, id)) markCycleComponent(id);
    }

    const rolesById = Object.create(null);
    const finalIds = [];
    const standaloneExternalIds = [];
    const unplacedIds = [];
    const knownExternalIds = [];
    for (const id of itemOrder) {
      const hasIngredients = ingredientsById[id].length > 0;
      const hasDependents = (dependentsById[id] || []).length > 0;
      const isExternal = externalSet.has(id);
      if (isExternal) knownExternalIds.push(id);
      let role;
      if (!hasIngredients && !hasDependents) {
        if (isExternal) {
          role = "external";
          standaloneExternalIds.push(id);
        } else {
          role = "unplaced";
          unplacedIds.push(id);
        }
      } else if (hasIngredients && !hasDependents && !isExternal) {
        role = "final";
        finalIds.push(id);
      } else if (hasIngredients && hasDependents) {
        role = "intermediate";
      } else if (!hasIngredients && hasDependents) {
        role = "raw";
      } else {
        role = "external";
      }
      rolesById[id] = role;
    }

    const reachable = new Set();
    function markReachable(id) {
      if (reachable.has(id) || !Object.prototype.hasOwnProperty.call(itemsById, id)) return;
      reachable.add(id);
      for (const edge of ingredientsById[id] || []) markReachable(edge.to);
    }
    finalIds.forEach(markReachable);
    const standaloneSet = new Set(standaloneExternalIds.concat(unplacedIds));
    const unrootedIds = itemOrder.filter((id) => !reachable.has(id) && !standaloneSet.has(id));

    const nodes = itemOrder.map((id) => ({
      ...itemsById[id],
      known: true,
      role: rolesById[id],
      isExternal: externalSet.has(id),
      inCycle: cycleIds.has(id),
      ingredientCount: ingredientsById[id].length,
      dependentCount: (dependentsById[id] || []).length,
    }));
    for (const id of unknownOrder) {
      nodes.push({
        id,
        known: false,
        role: "unknown",
        isExternal: false,
        inCycle: false,
        ingredientCount: 0,
        dependentCount: (dependentsById[id] || []).length,
      });
      rolesById[id] = "unknown";
    }

    return {
      nodes,
      edges,
      finalIds,
      externalIds: knownExternalIds,
      standaloneExternalIds,
      unplacedIds,
      standaloneIds: standaloneExternalIds.concat(unplacedIds),
      unrootedIds,
      unknownIngredients,
      cycles,
      itemsById,
      ingredientsById,
      dependentsById,
      rolesById,
    };
  }

  function analyzeBuildingFlow(items, buildings, options) {
    const itemList = Array.isArray(items) ? items : [];
    const buildingList = Array.isArray(buildings) ? buildings : [];
    const settings = options && typeof options === "object" ? options : {};
    const producerByItemId =
      settings.producerByItemId && typeof settings.producerByItemId === "object"
        ? settings.producerByItemId
        : {};
    const relationsById =
      settings.relationsById && typeof settings.relationsById === "object"
        ? settings.relationsById
        : {};
    const sourceIds = new Set(
      (settings.sourceIds instanceof Set
        ? Array.from(settings.sourceIds)
        : Array.isArray(settings.sourceIds)
          ? settings.sourceIds
          : [])
        .map((id) => String(id || "").trim())
        .filter(Boolean),
    );
    const itemsById = Object.create(null);
    itemList.forEach((item) => {
      if (item && item.id) itemsById[String(item.id)] = item;
    });

    const nodeById = Object.create(null);
    const nodeOrder = [];
    buildingList.forEach((building, index) => {
      if (!building || !building.id) return;
      const id = String(building.id);
      if (!Object.prototype.hasOwnProperty.call(nodeById, id)) nodeOrder.push(id);
      nodeById[id] = {
        ...building,
        id,
        source: sourceIds.has(id) || building.kind === "source",
        originalOrder: index,
        productIds: [],
        incoming: [],
        outgoing: [],
      };
    });

    function producerFor(item) {
      if (!item || !item.id) return "";
      const mapped = producerByItemId[item.id];
      return String(mapped || item.bld || "").trim();
    }

    itemList.forEach((item) => {
      const producerId = producerFor(item);
      if (producerId && nodeById[producerId]) nodeById[producerId].productIds.push(String(item.id));
    });

    const edgeByKey = new Map();
    let dependencyCount = 0;
    function appendDependency(product, relation, origin) {
      const ingredientId = relationTarget(relation);
      const ingredient = itemsById[ingredientId];
      const from = producerFor(ingredient);
      const to = producerFor(product);
      if (!from || !to || from === to || !nodeById[from] || !nodeById[to]) return;
      const key = `${from}\u0000${to}`;
      let edge = edgeByKey.get(key);
      if (!edge) {
        edge = {
          from,
          to,
          weight: 0,
          recipeUses: 0,
          sourceUses: 0,
          itemIds: [],
          productIds: [],
          relations: [],
        };
        edgeByKey.set(key, edge);
      }
      edge.weight += 1;
      if (origin === "source") edge.sourceUses += 1;
      else edge.recipeUses += 1;
      if (!edge.itemIds.includes(ingredientId)) edge.itemIds.push(ingredientId);
      if (!edge.productIds.includes(String(product.id))) edge.productIds.push(String(product.id));
      edge.relations.push({
        ingredientId,
        productId: String(product.id),
        origin,
        quantity: Math.max(1, Number.parseInt(relation.q, 10) || 1),
        label: relation.label || "",
      });
      dependencyCount += 1;
    }

    itemList.forEach((item) => {
      (Array.isArray(item.ing) ? item.ing : []).forEach((relation) =>
        appendDependency(item, relation, "recipe"),
      );
      (!normalizeIngredients(item.ing).length && Array.isArray(relationsById[item.id])
        ? relationsById[item.id]
        : []).forEach((relation) =>
        appendDependency(item, relation, "source"),
      );
    });

    const edges = Array.from(edgeByKey.values());
    edges.forEach((edge) => {
      nodeById[edge.from].outgoing.push(edge);
      nodeById[edge.to].incoming.push(edge);
    });

    const adjacency = Object.create(null);
    nodeOrder.forEach((id) => {
      adjacency[id] = [];
    });
    edges.forEach((edge) => adjacency[edge.from].push(edge.to));
    nodeOrder.forEach((id) => {
      adjacency[id].sort(
        (left, right) => nodeById[left].originalOrder - nodeById[right].originalOrder,
      );
    });

    let visitIndex = 0;
    const indexes = Object.create(null);
    const lowLinks = Object.create(null);
    const stack = [];
    const onStack = new Set();
    const components = [];
    function strongConnect(id) {
      indexes[id] = visitIndex;
      lowLinks[id] = visitIndex;
      visitIndex += 1;
      stack.push(id);
      onStack.add(id);
      adjacency[id].forEach((nextId) => {
        if (!Object.prototype.hasOwnProperty.call(indexes, nextId)) {
          strongConnect(nextId);
          lowLinks[id] = Math.min(lowLinks[id], lowLinks[nextId]);
        } else if (onStack.has(nextId)) {
          lowLinks[id] = Math.min(lowLinks[id], indexes[nextId]);
        }
      });
      if (lowLinks[id] !== indexes[id]) return;
      const ids = [];
      let current;
      do {
        current = stack.pop();
        onStack.delete(current);
        ids.push(current);
      } while (current !== id);
      ids.sort((left, right) => nodeById[left].originalOrder - nodeById[right].originalOrder);
      components.push({
        id: components.length,
        ids,
        originalOrder: Math.min(...ids.map((nodeId) => nodeById[nodeId].originalOrder)),
        incoming: new Set(),
        outgoing: new Set(),
        layer: 0,
      });
    }
    nodeOrder.forEach((id) => {
      if (!Object.prototype.hasOwnProperty.call(indexes, id)) strongConnect(id);
    });

    const componentByNodeId = Object.create(null);
    components.forEach((component) => {
      component.ids.forEach((id) => {
        componentByNodeId[id] = component;
      });
    });
    edges.forEach((edge) => {
      const from = componentByNodeId[edge.from];
      const to = componentByNodeId[edge.to];
      if (from === to) return;
      from.outgoing.add(to.id);
      to.incoming.add(from.id);
    });

    const componentById = new Map(components.map((component) => [component.id, component]));
    const indegrees = new Map(
      components.map((component) => [component.id, component.incoming.size]),
    );
    const ready = components
      .filter((component) => component.incoming.size === 0)
      .sort((left, right) => left.originalOrder - right.originalOrder);
    const orderedComponents = [];
    while (ready.length) {
      const component = ready.shift();
      orderedComponents.push(component);
      Array.from(component.outgoing)
        .map((id) => componentById.get(id))
        .sort((left, right) => left.originalOrder - right.originalOrder)
        .forEach((next) => {
          next.layer = Math.max(next.layer, component.layer + 1);
          indegrees.set(next.id, indegrees.get(next.id) - 1);
          if (indegrees.get(next.id) === 0) {
            ready.push(next);
            ready.sort((left, right) => left.originalOrder - right.originalOrder);
          }
        });
    }

    const itemDepthById = Object.create(null);
    function itemDepth(id, path) {
      if (Object.prototype.hasOwnProperty.call(itemDepthById, id)) return itemDepthById[id];
      if (path.has(id)) return 0;
      const item = itemsById[id];
      if (!item) return 0;
      const nextPath = new Set(path);
      nextPath.add(id);
      const relations = (Array.isArray(item.ing) ? item.ing : [])
        .map((relation) => ({ relation, origin: "recipe" }))
        .concat(
          (!normalizeIngredients(item.ing).length && Array.isArray(relationsById[id])
            ? relationsById[id]
            : []).map((relation) => ({
            relation,
            origin: "source",
          })),
        );
      if (!relations.length) {
        itemDepthById[id] = 0;
        return 0;
      }
      const requiredDepths = [];
      const alternativeDepths = [];
      relations.forEach(({ relation }) => {
        const targetId = relationTarget(relation);
        const depth = itemDepth(targetId, nextPath);
        if (relation && relation.mode === "alternative") alternativeDepths.push(depth);
        else requiredDepths.push(depth);
      });
      const requiredDepth = requiredDepths.length ? Math.max(...requiredDepths) : -1;
      const alternativeDepth = alternativeDepths.length ? Math.min(...alternativeDepths) : -1;
      itemDepthById[id] = 1 + Math.max(requiredDepth, alternativeDepth, -1);
      return itemDepthById[id];
    }
    itemList.forEach((item) => {
      if (item && item.id) itemDepth(String(item.id), new Set());
    });

    const productDepthStrategy =
      settings.layerStrategy === "earliest-product" || settings.layerStrategy === "product-depth";
    const requestedDepthPercentile = Number(settings.productDepthPercentile);
    const depthPercentile = settings.layerStrategy === "earliest-product"
      ? 0
      : Number.isFinite(requestedDepthPercentile)
        ? Math.min(1, Math.max(0, requestedDepthPercentile))
        : 0.5;
    nodeOrder.forEach((id) => {
      const node = nodeById[id];
      const component = componentByNodeId[id];
      node.productDepths = node.productIds.map((productId) => itemDepthById[productId] || 0);
      const sortedProductDepths = node.productDepths.slice().sort((left, right) => left - right);
      node.layer = productDepthStrategy && sortedProductDepths.length
        ? sortedProductDepths[Math.floor((sortedProductDepths.length - 1) * depthPercentile)]
        : component.layer;
      node.cycle = component.ids.length > 1;
      node.incomingWeight = node.incoming.reduce((sum, edge) => sum + edge.weight, 0);
      node.outgoingWeight = node.outgoing.reduce((sum, edge) => sum + edge.weight, 0);
      node.connected = Boolean(node.incoming.length || node.outgoing.length);
    });
    if (productDepthStrategy) {
      const sourceEdges = edges.filter((edge) => edge.sourceUses > 0);
      const sourceAdjacency = Object.create(null);
      nodeOrder.forEach((id) => {
        sourceAdjacency[id] = [];
      });
      sourceEdges.forEach((edge) => sourceAdjacency[edge.from].push(edge.to));
      function sourcePathExists(from, target, visited) {
        if (from === target) return true;
        if (visited.has(from)) return false;
        visited.add(from);
        return sourceAdjacency[from].some((nextId) => sourcePathExists(nextId, target, visited));
      }
      const acyclicSourceEdges = sourceEdges.filter(
        (edge) => !sourcePathExists(edge.to, edge.from, new Set()),
      );
      for (let pass = 0; pass < nodeOrder.length; pass += 1) {
        let changed = false;
        acyclicSourceEdges.forEach((edge) => {
          const from = nodeById[edge.from];
          const to = nodeById[edge.to];
          const nextLayer = Math.min(itemList.length, from.layer + 1);
          if (to.layer < nextLayer) {
            to.layer = nextLayer;
            changed = true;
          }
        });
        if (!changed) break;
      }
    }
    const maxLayer = nodeOrder.reduce(
      (maximum, id) => Math.max(maximum, nodeById[id].layer),
      0,
    );
    const layers = Array.from({ length: maxLayer + 1 }, () => []);
    nodeOrder.forEach((id) => layers[nodeById[id].layer].push(nodeById[id]));
    layers.forEach((layer) => {
      layer.sort(
        (left, right) =>
          Number(right.source) - Number(left.source) ||
          right.outgoingWeight - left.outgoingWeight ||
          left.originalOrder - right.originalOrder,
      );
    });
    const sequence = layers.flat();
    sequence.forEach((node, index) => {
      node.sequence = index + 1;
    });

    return {
      nodes: nodeOrder.map((id) => nodeById[id]),
      nodeById,
      edges,
      layers,
      sequence,
      components,
      dependencyCount,
      itemDepthById,
      layerStrategy: productDepthStrategy ? settings.layerStrategy : "dependency",
      productDepthPercentile: productDepthStrategy ? depthPercentile : null,
      connectedNodeCount: nodeOrder.filter((id) => nodeById[id].connected).length,
      independentIds: nodeOrder.filter((id) => !nodeById[id].connected),
      cycleIds: nodeOrder.filter((id) => nodeById[id].cycle),
    };
  }

  function expandProductionTree(network, rootId, options) {
    const graph = network && typeof network === "object" ? network : {};
    const settings = options && typeof options === "object" ? options : {};
    const ingredientsById = graph.ingredientsById || Object.create(null);
    const itemsById = graph.itemsById || Object.create(null);
    const rolesById = graph.rolesById || Object.create(null);
    const rootQuantity = positiveQuantity(settings.quantity, 1);
    const requestedDepth = Number(settings.maxDepth);
    const maxDepth = Number.isFinite(requestedDepth) && requestedDepth >= 0
      ? Math.floor(requestedDepth)
      : Infinity;

    function build(id, relation, totalQty, depth, ancestors) {
      const cycleStart = ancestors.indexOf(id);
      const known = Object.prototype.hasOwnProperty.call(itemsById, id);
      const unitQty = relation ? positiveQuantity(relation.q, 1) : 1;
      const base = {
        id,
        item: known ? itemsById[id] : null,
        known,
        status: cycleStart >= 0 ? "cycle" : known ? "known" : "unknown",
        role: rolesById[id] || "unknown",
        depth,
        unitQty,
        directQty: unitQty,
        totalQty,
        relation: relation || null,
        edge: relation || null,
        children: [],
      };
      if (relation) {
        for (const key of ["kind", "mode", "label", "outputQty"]) {
          if (Object.prototype.hasOwnProperty.call(relation, key)) base[key] = relation[key];
        }
      }
      if (cycleStart >= 0) {
        base.cyclePath = ancestors.slice(cycleStart).concat(id);
        return base;
      }
      const relations = ingredientsById[id] || [];
      if (!known || depth >= maxDepth) {
        if (known && relations.length) base.truncated = true;
        return base;
      }
      const nextAncestors = ancestors.concat(id);
      base.children = relations.map((childRelation) => {
        const childQuantity = positiveQuantity(childRelation.q, 1);
        return build(
          childRelation.to,
          childRelation,
          totalQty * childQuantity,
          depth + 1,
          nextAncestors,
        );
      });
      return base;
    }

    return build(String(rootId), null, rootQuantity, 0, []);
  }

  function layoutProductionNetwork(network, options) {
    const graph = network && typeof network === "object" ? network : {};
    const settings = options && typeof options === "object" ? options : {};
    const ingredientsById = graph.ingredientsById || Object.create(null);
    const dependentsById = graph.dependentsById || Object.create(null);
    const itemsById = graph.itemsById || Object.create(null);
    const rolesById = graph.rolesById || Object.create(null);
    const roots = (Array.isArray(settings.rootIds) ? settings.rootIds : graph.finalIds || [])
      .map((id) => String(id))
      .filter((id, index, ids) => id && ids.indexOf(id) === index);
    const nodeWidth = positiveQuantity(settings.nodeWidth, 128);
    const nodeHeight = positiveQuantity(settings.nodeHeight, 26);
    const rowGap = Math.max(0, Number(settings.rowGap) || 5);
    const columnGap = Math.max(0, Number(settings.columnGap) || 10);
    const bandGap = Math.max(20, Number(settings.bandGap) || 110);
    const padding = Math.max(0, Number(settings.padding) || 24);
    const headerHeight = Math.max(0, Number(settings.headerHeight) || 34);
    const targetAspect = positiveQuantity(settings.targetAspect, 1.85);
    const depthById = Object.create(null);
    const included = new Set();

    function visit(id, depth, path) {
      if (path.has(id)) return;
      included.add(id);
      const previous = depthById[id];
      if (previous != null && previous >= depth) return;
      depthById[id] = depth;
      const nextPath = new Set(path);
      nextPath.add(id);
      for (const edge of ingredientsById[id] || []) visit(edge.to, depth + 1, nextPath);
    }

    for (const rootId of roots) visit(rootId, 0, new Set());
    const ids = Array.from(included);
    const maxDepth = ids.reduce((maximum, id) => Math.max(maximum, depthById[id] || 0), 0);
    const layers = Array.from({ length: maxDepth + 1 }, () => []);
    for (const id of ids) layers[depthById[id] || 0].push(id);

    function nodeLabel(id) {
      const item = itemsById[id];
      return String((item && (item.nameCN || item.name)) || id);
    }

    const groupById = settings.groupById && typeof settings.groupById === "object"
      ? settings.groupById
      : null;
    const groupOrderById = settings.groupOrderById && typeof settings.groupOrderById === "object"
      ? settings.groupOrderById
      : Object.create(null);
    const itemOrderById = settings.itemOrderById && typeof settings.itemOrderById === "object"
      ? settings.itemOrderById
      : Object.create(null);
    const orderById = Object.create(null);
    layers.forEach((layer, depth) => {
      function parentRank(id) {
        const parents = (dependentsById[id] || [])
          .map((edge) => orderById[edge.from])
          .filter((rank) => Number.isFinite(rank));
        return parents.length
          ? parents.reduce((sum, rank) => sum + rank, 0) / parents.length
          : Number.MAX_SAFE_INTEGER;
      }
      if (groupById) {
        const groups = new Map();
        for (const id of layer) {
          const key = String(groupById[id] || `__ungrouped:${id}`);
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(id);
        }
        const blocks = Array.from(groups, ([key, ids]) => {
          const parentRanks = ids.map(parentRank).filter((rank) => Number.isFinite(rank) && rank < Number.MAX_SAFE_INTEGER);
          return {
            key,
            ids,
            parentRank: parentRanks.length
              ? parentRanks.reduce((sum, rank) => sum + rank, 0) / parentRanks.length
              : Number.MAX_SAFE_INTEGER,
            groupOrder: Number.isFinite(groupOrderById[key]) ? groupOrderById[key] : Number.MAX_SAFE_INTEGER,
          };
        });
        blocks.sort((left, right) =>
          (depth > 0 && left.parentRank !== right.parentRank ? left.parentRank - right.parentRank : 0)
          || left.groupOrder - right.groupOrder
          || left.key.localeCompare(right.key));
        const ordered = [];
        for (const block of blocks) {
          block.ids.sort((left, right) => {
            const leftOrder = Number.isFinite(itemOrderById[left]) ? itemOrderById[left] : Number.MAX_SAFE_INTEGER;
            const rightOrder = Number.isFinite(itemOrderById[right]) ? itemOrderById[right] : Number.MAX_SAFE_INTEGER;
            return leftOrder - rightOrder
              || nodeLabel(left).localeCompare(nodeLabel(right), "zh-CN")
              || left.localeCompare(right);
          });
          ordered.push(...block.ids);
        }
        layer.splice(0, layer.length, ...ordered);
      } else {
        layer.sort((left, right) => {
          if (depth > 0) {
            const leftRank = parentRank(left);
            const rightRank = parentRank(right);
            if (leftRank !== rightRank) return leftRank - rightRank;
          }
          return nodeLabel(left).localeCompare(nodeLabel(right), "zh-CN") || left.localeCompare(right);
        });
      }
      layer.forEach((id, index) => {
        orderById[id] = index;
      });
    });

    const pitch = nodeHeight + rowGap;
    function dimensionsForRows(rowsPerColumn) {
      const bands = layers.map((layer) => {
        const columns = Math.max(1, Math.ceil(layer.length / rowsPerColumn));
        return {
          columns,
          width: columns * nodeWidth + Math.max(0, columns - 1) * columnGap,
          rows: Math.min(rowsPerColumn, Math.max(1, layer.length)),
        };
      });
      const width = padding * 2 + bands.reduce((sum, band) => sum + band.width, 0)
        + Math.max(0, bands.length - 1) * bandGap;
      const height = padding * 2 + headerHeight
        + Math.max(1, ...bands.map((band) => band.rows)) * pitch - rowGap;
      return { bands, width, height };
    }

    let rowsPerColumn = Number.parseInt(settings.rowsPerColumn, 10);
    if (!Number.isFinite(rowsPerColumn) || rowsPerColumn < 1) {
      let bestRows = 36;
      let bestScore = Infinity;
      for (let candidate = 28; candidate <= 64; candidate += 1) {
        const measured = dimensionsForRows(candidate);
        const score = Math.abs(Math.log((measured.width / measured.height) / targetAspect));
        if (score < bestScore) {
          bestRows = candidate;
          bestScore = score;
        }
      }
      rowsPerColumn = bestRows;
    }

    const measured = dimensionsForRows(rowsPerColumn);
    const bandLabels = ["最终产物", "直接原料", "二级原料", "三级原料"];
    let bandX = padding;
    const bands = measured.bands.map((band, depth) => {
      const result = {
        depth,
        x: bandX,
        y: padding,
        width: band.width,
        height: measured.height - padding * 2,
        count: layers[depth].length,
        columns: band.columns,
        label: bandLabels[depth] || `第 ${depth} 层原料`,
      };
      bandX += band.width + bandGap;
      return result;
    });

    const nodes = [];
    const positionedById = Object.create(null);
    layers.forEach((layer, depth) => {
      const band = bands[depth];
      layer.forEach((id, index) => {
        const column = Math.floor(index / rowsPerColumn);
        const row = index % rowsPerColumn;
        const remaining = layer.length - column * rowsPerColumn;
        const rowsInColumn = Math.min(rowsPerColumn, remaining);
        const yOffset = (Math.min(rowsPerColumn, Math.max(1, band.count)) - rowsInColumn) * pitch / 2;
        const node = {
          id,
          depth,
          role: rolesById[id] || "unknown",
          known: Object.prototype.hasOwnProperty.call(itemsById, id),
          x: band.x + column * (nodeWidth + columnGap),
          y: padding + headerHeight + yOffset + row * pitch,
          width: nodeWidth,
          height: nodeHeight,
        };
        nodes.push(node);
        positionedById[id] = node;
      });
    });

    const edges = [];
    for (const from of ids) {
      for (const edge of ingredientsById[from] || []) {
        if (!positionedById[edge.to]) continue;
        edges.push({ ...edge, from, to: edge.to });
      }
    }

    return {
      bands,
      depthById,
      edges,
      height: measured.height,
      maxDepth,
      nodes,
      positionedById,
      rootIds: roots,
      rowsPerColumn,
      width: measured.width,
    };
  }

  function calculateNeeds(items, state, options) {
    const settings = options && typeof options === "object" ? options : {};
    const batchOutputs = settings.batchOutputs && typeof settings.batchOutputs === "object"
      ? settings.batchOutputs
      : {};
    const dependents = new Map(items.map((item) => [item.id, []]));
    for (const item of items) {
      for (const ingredient of normalizeIngredients(item.ing)) {
        if (!dependents.has(ingredient.i)) dependents.set(ingredient.i, []);
        dependents.get(ingredient.i).push({ id: item.id, q: ingredient.q });
      }
    }

    const needs = {};
    const visiting = new Set();
    function get(itemId) {
      if (Object.prototype.hasOwnProperty.call(needs, itemId)) return needs[itemId];
      if (visiting.has(itemId)) return 0;
      visiting.add(itemId);
      const downstream = (dependents.get(itemId) || []).reduce((total, dependent) => {
        const dependentNeed = get(dependent.id);
        const outputPerBatch = Math.max(
          1,
          Number.parseInt(batchOutputs[dependent.id], 10) || 1,
        );
        return total + Math.ceil(dependentNeed / outputPerBatch) * dependent.q;
      }, 0);
      visiting.delete(itemId);
      const itemState = state[itemId] || {};
      const stock = Math.max(0, Number.parseInt(itemState.stock, 10) || 0);
      const target = targetQuantity(itemState.target);
      needs[itemId] = Math.max(0, target + downstream - stock);
      return needs[itemId];
    }

    for (const item of items) get(item.id);
    return needs;
  }

  function simulateProductionDemand(network, rootId, quantity, inventory, options) {
    const graph = network && typeof network === "object" ? network : {};
    const settings = options && typeof options === "object" ? options : {};
    const itemsById = graph.itemsById || Object.create(null);
    const ingredientsById = graph.ingredientsById || Object.create(null);
    const batchOutputs = settings.batchOutputs && typeof settings.batchOutputs === "object"
      ? settings.batchOutputs
      : {};
    const requestedId = String(rootId || "").trim();
    const requestedQuantity = Math.max(1, Math.ceil(positiveQuantity(quantity, 1)));
    const startingInventory = Object.create(null);
    for (const [id, value] of Object.entries(inventory || {})) {
      startingInventory[id] = Math.max(0, Number.parseInt(value, 10) || 0);
    }

    function createState() {
      return {
        available: { ...startingInventory },
        generatedAvailable: Object.create(null),
        totalsById: Object.create(null),
        nodeIds: new Set(),
        edgeKeys: new Set(),
        alternatives: [],
        cycles: [],
        unknownIds: new Set(),
      };
    }

    function cloneState(state) {
      const totalsById = Object.create(null);
      for (const [id, total] of Object.entries(state.totalsById)) totalsById[id] = { ...total };
      return {
        available: { ...state.available },
        generatedAvailable: { ...state.generatedAvailable },
        totalsById,
        nodeIds: new Set(state.nodeIds),
        edgeKeys: new Set(state.edgeKeys),
        alternatives: state.alternatives.map((entry) => ({ ...entry })),
        cycles: state.cycles.map((path) => path.slice()),
        unknownIds: new Set(state.unknownIds),
      };
    }

    function replaceState(target, source) {
      target.available = source.available;
      target.generatedAvailable = source.generatedAvailable;
      target.totalsById = source.totalsById;
      target.nodeIds = source.nodeIds;
      target.edgeKeys = source.edgeKeys;
      target.alternatives = source.alternatives;
      target.cycles = source.cycles;
      target.unknownIds = source.unknownIds;
    }

    function edgeKey(from, to) {
      return `${String(from)}\u0000${String(to)}`;
    }

    function totalFor(state, id, depth) {
      if (!state.totalsById[id]) {
        state.totalsById[id] = {
          id,
          requested: 0,
          stockUsed: 0,
          productionNeeded: 0,
          produced: 0,
          batches: 0,
          surplus: 0,
          shortage: 0,
          maxDepth: depth,
        };
      }
      state.totalsById[id].maxDepth = Math.max(state.totalsById[id].maxDepth, depth);
      return state.totalsById[id];
    }

    function shortageScore(state) {
      return Object.values(state.totalsById).reduce((sum, total) => sum + total.shortage, 0);
    }

    function batchScore(state) {
      return Object.values(state.totalsById).reduce((sum, total) => sum + total.batches, 0);
    }

    function relationQuantity(edge, producedUnits, batches) {
      const unitQuantity = Math.max(1, Number.parseInt(edge && edge.q, 10) || 1);
      if (edge && edge.origin === "recipe") return batches * unitQuantity;
      const outputQuantity = Math.max(1, Number.parseInt(edge && edge.outputQty, 10) || 1);
      return Math.ceil(producedUnits / outputQuantity) * unitQuantity;
    }

    function processRequirement(state, id, quantityNeeded, ancestors, depth) {
      const needed = Math.max(0, Math.ceil(Number(quantityNeeded) || 0));
      if (!needed) return { ids: [], seconds: 0 };
      const total = totalFor(state, id, depth);
      total.requested += needed;
      state.nodeIds.add(id);

      const available = Math.max(0, Number.parseInt(state.available[id], 10) || 0);
      const generatedAvailable = Math.min(available, Math.max(0, Number.parseInt(state.generatedAvailable[id], 10) || 0));
      const originalAvailable = available - generatedAvailable;
      const originalUsed = Math.min(needed, originalAvailable);
      const generatedUsed = Math.min(needed - originalUsed, generatedAvailable);
      const used = originalUsed + generatedUsed;
      total.stockUsed += originalUsed;
      state.generatedAvailable[id] = generatedAvailable - generatedUsed;
      state.available[id] = available - used;
      const remaining = needed - used;
      if (!remaining) return { ids: [id], seconds: 0 };

      const cycleStart = ancestors.indexOf(id);
      if (cycleStart >= 0) {
        total.shortage += remaining;
        const cyclePath = ancestors.slice(cycleStart).concat(id);
        if (!state.cycles.some((path) => path.join("\u0000") === cyclePath.join("\u0000"))) {
          state.cycles.push(cyclePath);
        }
        return { ids: [id], seconds: 0, cycleBlocked: true };
      }

      const item = itemsById[id];
      const relations = Array.isArray(ingredientsById[id]) ? ingredientsById[id] : [];
      if (!item) {
        total.shortage += remaining;
        state.unknownIds.add(id);
        return { ids: [id], seconds: 0 };
      }
      if (!relations.length && !item.bld) {
        total.shortage += remaining;
        return { ids: [id], seconds: Math.max(0, Number(item.t) || 0) };
      }

      const outputPerBatch = Math.max(1, Number.parseInt(batchOutputs[id], 10) || 1);
      const batches = Math.ceil(remaining / outputPerBatch);
      const produced = batches * outputPerBatch;
      const surplus = produced - remaining;
      total.productionNeeded += remaining;
      total.produced += produced;
      total.batches += batches;
      const nextAncestors = ancestors.concat(id);
      const mandatory = relations.filter((edge) => edge.mode !== "alternative");
      const alternatives = relations.filter((edge) => edge.mode === "alternative");
      const childResults = [];
      for (const edge of mandatory) {
        state.edgeKeys.add(edgeKey(id, edge.to));
        childResults.push(processRequirement(
          state,
          edge.to,
          relationQuantity(edge, produced, batches),
          nextAncestors,
          depth + 1,
        ));
      }

      if (alternatives.length) {
        let best = null;
        alternatives.forEach((edge, index) => {
          const trial = cloneState(state);
          trial.edgeKeys.add(edgeKey(id, edge.to));
          const childQuantity = relationQuantity(edge, produced, batches);
          const result = processRequirement(trial, edge.to, childQuantity, nextAncestors, depth + 1);
          trial.alternatives.push({
            from: id,
            to: edge.to,
            quantity: childQuantity,
            optionCount: alternatives.length,
          });
          const score = [shortageScore(trial), batchScore(trial), index];
          if (!best || score[0] < best.score[0]
            || (score[0] === best.score[0] && score[1] < best.score[1])
            || (score[0] === best.score[0] && score[1] === best.score[1] && score[2] < best.score[2])) {
            best = { state: trial, result, score };
          }
        });
        if (best) {
          replaceState(state, best.state);
          childResults.push(best.result);
        }
      }

      const longestChild = childResults.reduce(
        (longest, child) => child.seconds > longest.seconds ? child : longest,
        { ids: [], seconds: 0 },
      );
      const cycleBlocked = childResults.some((child) => child.cycleBlocked);
      // Surplus belongs to the completed batch. Publishing it before resolving
      // the ingredients lets a batch supply its own inputs and hide a cycle.
      if (surplus && !cycleBlocked) {
        state.available[id] = (state.available[id] || 0) + surplus;
        state.generatedAvailable[id] = (state.generatedAvailable[id] || 0) + surplus;
      }
      return {
        ids: [id].concat(longestChild.ids),
        seconds: Math.max(0, Number(item.t) || 0) * batches + longestChild.seconds,
        cycleBlocked,
      };
    }

    const state = createState();
    const critical = requestedId && itemsById[requestedId]
      ? processRequirement(state, requestedId, requestedQuantity, [], 0)
      : { ids: requestedId ? [requestedId] : [], seconds: 0 };
    if (requestedId && !itemsById[requestedId]) {
      const total = totalFor(state, requestedId, 0);
      total.requested = requestedQuantity;
      total.shortage = requestedQuantity;
      state.nodeIds.add(requestedId);
      state.unknownIds.add(requestedId);
    }

    const totals = Object.values(state.totalsById);
    totals.forEach((total) => { total.surplus = state.generatedAvailable[total.id] || 0; });
    const tasks = totals
      .filter((total) => total.productionNeeded > 0)
      .map((total) => ({ ...total, item: itemsById[total.id] || null }))
      .sort((left, right) => right.maxDepth - left.maxDepth || left.id.localeCompare(right.id));
    const shortages = totals
      .filter((total) => total.shortage > 0)
      .map((total) => ({ ...total, item: itemsById[total.id] || null }))
      .sort((left, right) => right.maxDepth - left.maxDepth || right.shortage - left.shortage || left.id.localeCompare(right.id));
    const equipmentById = Object.create(null);
    for (const task of tasks) {
      const buildingId = task.item && task.item.bld;
      if (!buildingId) continue;
      if (!equipmentById[buildingId]) equipmentById[buildingId] = { id: buildingId, itemIds: [], batches: 0, seconds: 0 };
      equipmentById[buildingId].itemIds.push(task.id);
      equipmentById[buildingId].batches += task.batches;
      equipmentById[buildingId].seconds += Math.max(0, Number(task.item.t) || 0) * task.batches;
    }
    const rootTotal = state.totalsById[requestedId] || {
      requested: requestedQuantity,
      stockUsed: 0,
      productionNeeded: 0,
      produced: 0,
      batches: 0,
      surplus: 0,
      shortage: requestedQuantity,
    };

    return {
      rootId: requestedId,
      quantity: requestedQuantity,
      root: { ...rootTotal },
      totalsById: state.totalsById,
      tasks,
      shortages,
      equipment: Object.values(equipmentById),
      criticalPath: { ids: critical.ids, seconds: critical.seconds },
      alternatives: state.alternatives,
      cycles: state.cycles,
      unknownIds: Array.from(state.unknownIds),
      nodeIds: Array.from(state.nodeIds),
      edgeKeys: Array.from(state.edgeKeys),
      inventoryAfter: { ...state.available },
      readyFromInventory: rootTotal.stockUsed >= requestedQuantity,
    };
  }

  function createsCycle(items, itemId, ingredients) {
    const itemMap = new Map(items.map((item) => [item.id, item]));
    function reachesItem(id, visited) {
      if (id === itemId) return true;
      if (visited.has(id)) return false;
      visited.add(id);
      const item = itemMap.get(id);
      return Boolean(
        item &&
          (item.ing || []).some((ingredient) => reachesItem(ingredient.i, new Set(visited))),
      );
    }
    return normalizeIngredients(ingredients).some((ingredient) =>
      reachesItem(ingredient.i, new Set()),
    );
  }

  function allocateReadyQuantities(candidates, stock, options) {
    const settings = options && typeof options === "object" ? options : {};
    const batchOutputs = settings.batchOutputs && typeof settings.batchOutputs === "object"
      ? settings.batchOutputs
      : {};
    const available = {};
    for (const [id, quantity] of Object.entries(stock || {})) {
      available[id] = Math.max(0, Number.parseInt(quantity, 10) || 0);
    }

    return (Array.isArray(candidates) ? candidates : []).map((candidate) => {
      const shortage = Math.max(0, Number.parseInt(candidate.shortage, 10) || 0);
      const ingredients = normalizeIngredients(candidate.ing);
      const outputPerBatch = Math.max(1, Number.parseInt(batchOutputs[candidate.id], 10) || 1);
      const requestedBatches = Math.ceil(shortage / outputPerBatch);
      let readyBatches = requestedBatches;
      if (ingredients.length) {
        readyBatches = Math.min(
          requestedBatches,
          ...ingredients.map((ingredient) =>
            Math.floor((available[ingredient.i] || 0) / ingredient.q),
          ),
        );
      }
      readyBatches = Math.max(0, readyBatches);
      const readyQty = readyBatches * outputPerBatch;
      for (const ingredient of ingredients) {
        available[ingredient.i] = Math.max(
          0,
          (available[ingredient.i] || 0) - readyBatches * ingredient.q,
        );
      }
      const readiness = readyBatches >= requestedBatches ? "ready" : readyBatches > 0 ? "partial" : "blocked";
      return {
        ...candidate,
        ing: ingredients,
        outputPerBatch,
        readyBatches,
        readyQty,
        readiness,
      };
    });
  }

  function rankShortages(items, state, options) {
    const needs = calculateNeeds(items, state, options);
    const useCounts = new Map(items.map((item) => [item.id, 0]));
    for (const item of items) {
      for (const ingredient of normalizeIngredients(item.ing)) {
        useCounts.set(ingredient.i, (useCounts.get(ingredient.i) || 0) + 1);
      }
    }

    return items
      .map((item) => {
        const itemState = state[item.id] || {};
        const stock = Math.max(0, Number.parseInt(itemState.stock, 10) || 0);
        const target = targetQuantity(itemState.target);
        const ownShortage = Math.max(0, target - stock);
        const totalNeed = needs[item.id] || 0;
        const downstreamNeed = Math.max(0, totalNeed - ownShortage);
        const useCount = useCounts.get(item.id) || 0;
        const impact = 1 + Math.log2(useCount + 1);
        const score = totalNeed * impact + downstreamNeed * 2;
        return { id: item.id, totalNeed, ownShortage, downstreamNeed, useCount, score };
      })
      .filter((item) => item.totalNeed > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.downstreamNeed - a.downstreamNeed ||
          b.useCount - a.useCount ||
          b.totalNeed - a.totalNeed,
      );
  }

  return {
    analyzeBuildingFlow,
    analyzeProductionNetwork,
    allocateEvenInventory,
    allocateReadyQuantities,
    calculateNeeds,
    createsCycle,
    estimateProductionWorkload,
    expandProductionTree,
    layoutProductionNetwork,
    normalizeIngredients,
    rankShortages,
    simulateProductionDemand,
  };
});
