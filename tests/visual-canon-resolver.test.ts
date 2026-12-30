import { describe, it, expect, beforeEach } from "vitest";
import { resolveVisualCanonPrompt, resolveVisuallyRelevantCanonicalEntities } from "../src/visual-canon/resolver.js";
import { createDefaultArtDirection } from "../src/domain/art-direction.js";
import { StoryBible, canonicalEntitySchema, emptyStoryBible } from "../src/domain/story-bible.js";
import { Scene } from "../src/scenes/types.js";
import { testStory } from "./helpers.js";
import { VisualEntityProfile } from "../src/domain/visual-profile.js";
import { resolveVisualContinuity } from "../src/visual-canon/continuity.js";

describe("Visual Canon Prompt Resolver", () => {
  const story = testStory();
  const entityId1 = "ent_111111111111111111111111";
  const entityId2 = "ent_222222222222222222222222";

  let bible: StoryBible;
  const artDirection = createDefaultArtDirection("cinematic manhwa digital art").presets[0];

  it.each([true, false])("excludes an off-screen identity from visual grounding (structured evidence: %s)", structured => {
    const canonicalEntities = [
      canonicalEntitySchema.parse({ id: entityId1, canonicalName: "Asher Sterling", aliases: ["Asher"], type: "character", firstAppearance: 1, lastKnownAppearance: 1 }),
      canonicalEntitySchema.parse({ id: entityId2, canonicalName: "Seraphina", type: "character", firstAppearance: 1, lastKnownAppearance: 1 }),
    ];
    const scene: Scene = {
      id: "scene-010", startSeconds: 0, endSeconds: 5, summary: "Asher leaves while Seraphina watches.",
      visualPrompt: "Seraphina watches the alley exit. Keep Asher off-frame.", importance: "standard",
      characters: ["Seraphina"], entityIds: [entityId1, entityId2],
      artwork: { status: "pending", review: "unreviewed", versions: [] },
      castPresence: structured ? [{ character: "Asher Sterling", status: "off_screen", evidence: "Asher left." }] : undefined,
      sequence: { id: "alley", beat: "reaction", geography: "Exit opposite the brick wall", positions: [] },
    };
    const resolved = resolveVisualCanonPrompt({ scene, story, bible: { ...emptyStoryBible(), canonicalEntities }, artDirection, visualProfiles: {} });
    expect(resolved.hasOffscreenCast).toBe(true);
    expect(resolved.resolvedEntities.map(entity => entity.entityId)).not.toContain(entityId1);
    expect(resolved.shotBrief).toContain("Exit opposite the brick wall");
  });

  it.each(["The students watch.", "The survivors gather.", "A group of trainees crosses the courtyard.", "The guards hold the entrance."])(
    "adds uniform-aware crowd direction for %s", visualPrompt => {
      const scene: Scene = {
        id: "scene-001", startSeconds: 0, endSeconds: 5, summary: "The scene continues.",
        visualPrompt, importance: "standard", characters: [], entityIds: [],
        artwork: { status: "pending", review: "unreviewed", versions: [] },
      };
      const result = resolveVisualCanonPrompt({ scene, story, bible: emptyStoryBible(), artDirection, visualProfiles: {} });
      expect(result.prompt).toContain("CROWD IDENTITY:");
      expect(result.prompt).toContain("preserve its required colors, insignia, and garments");
      expect(result.prompt).toContain("vary any permitted fit, layers, and styling");
      expect(result.prompt).toContain("Reserve a named character’s distinctive outfit combination");
    },
  );

  it("allows only the required in-world display text when a shot specifies it", () => {
    const scene: Scene = {
      id: "scene-001", startSeconds: 0, endSeconds: 5, summary: "Asher checks the time.",
      visualPrompt: "A close view of the phone.", importance: "standard", characters: [], entityIds: [],
      artwork: { status: "pending", review: "unreviewed", versions: [] },
      requiredText: { text: "23:57", surface: "the phone screen" },
    };
    const resolve = (input: Scene) => resolveVisualCanonPrompt({ scene: input, story, bible: emptyStoryBible(), artDirection, visualProfiles: {} });
    const result = resolve(scene);
    expect(result.shotBrief).toContain('Show "23:57" legibly and upright on the phone screen');
    expect(result.prompt).toContain("Show only the specified in-world text.");
    expect(resolve({ ...scene, requiredText: undefined }).prompt).toContain("No text, captions, speech bubbles, logos, or watermarks.");
  });

  it("includes the setup through the selected shot and excludes the following reaction", () => {
    const scene: Scene = {
      startSeconds: 0, endSeconds: 10, importance: "standard", artwork: { status: "pending", review: "unreviewed", versions: [] },
      id: "scene-007", characters: [], entityIds: [], summary: "The pair approaches.", visualPrompt: "A medium shot of the pair.",
      narrationText: "The students arrived. Someone called from behind him. He turned around. She had her arm wrapped around his. He sneered and looked away.",
      narrationAnchor: "her arm wrapped around his",
    };
    const resolve = (input: Scene) => resolveVisualCanonPrompt({ scene: input, story, bible: emptyStoryBible(), artDirection, visualProfiles: {} }).prompt;
    const prompt = resolve(scene);
    expect(prompt).toContain("Someone called from behind him. He turned around. She had her arm wrapped around his");
    expect(prompt).not.toContain("sneered");
    expect(prompt).not.toContain("The students arrived");
    expect(resolve({ ...scene, narrationAnchor: undefined })).not.toContain("NARRATION THROUGH THE SELECTED MOMENT");
    expect(resolve({ ...scene, narrationText: scene.narrationText + " She had her arm wrapped around his again." }))
      .not.toContain("NARRATION THROUGH THE SELECTED MOMENT");
  });

  it("resolves retained scene IDs through merged canonical identities", () => {
    const target = { id: entityId1, canonicalName: "Ye Lingfei", type: "character", mergedFromIds: [entityId2] } as StoryBible["canonicalEntities"][number];
    const scene = { id: "scene-001", entityIds: [entityId2], characters: [] } as unknown as Scene;
    expect(resolveVisuallyRelevantCanonicalEntities(scene, { ...emptyStoryBible(), canonicalEntities: [target] }).map((entity) => entity.id)).toEqual([entityId1]);
  });

  beforeEach(() => {
    bible = {
      ...emptyStoryBible(),
      canonicalEntities: [
        {
          id: entityId1,
          canonicalName: "Li Chen",
          type: "character",
          description: "Young swordsman from the Mount Hua sect with a ragged cloak.",
          aliases: ["Junior Brother", "Chen'er"],
        } as any,
        {
          id: entityId2,
          canonicalName: "Azure Dragon Halberd",
          type: "item",
          description: "Ancient polearm with a dragon motif carved into celestial steel.",
          aliases: ["The Dragon Polearm"],
        } as any,
      ],
    };
  });

  const baseScene: Scene = {
    id: "scene-001",
    summary: "Li Chen draws his weapon at the mountain pass.",
    startSeconds: 0,
    endSeconds: 6,
    characters: ["Li Chen"],
    entityIds: [],
    location: "Mount Hua Misty Pass",
    visualPrompt: "Li Chen standing on the cliff edge facing the mist",
    importance: "major",
    artwork: { status: "pending", review: "unreviewed", versions: [] },
  };

  it("routes a cover name to the same character and selects only its scene look references", () => {
    const now = new Date().toISOString();
    const ref = (id: string, role: "primary_reference" | "expression_sheet") => ({
      id, role, entityId: entityId1, imagePath: id + ".png", approved: true, source: "style_sheet" as const, createdAt: now,
    });
    const profile: VisualEntityProfile = {
      id: "profile", entityId: entityId1, visualType: "character", status: "approved",
      appearance: "Lean build", visualPrompt: "", negativePrompt: "", notes: "",
      variants: [], revision: 1, createdAt: now, updatedAt: now,
      references: [ref("base", "primary_reference"), ref("masked", "expression_sheet")],
      appearanceEras: [{ id: "cover", name: "Jing masked", sceneAliases: ["Jing"], startChapter: 3, status: "approved", appearance: "Red-and-white face-covering mask", visualPrompt: "", referenceIds: ["masked"] }],
    };
    const resolve = (scene: Scene) => resolveVisualCanonPrompt({ scene, story, bible, visualProfiles: { [entityId1]: profile }, artDirection, chapter: 4 });
    const masked = resolve({ ...baseScene, summary: "Jing walks in.", characters: ["Jing"], entityIds: [] });
    expect(masked.resolvedEntities.map(entity => entity.entityId)).toEqual([entityId1]);
    expect(masked.resolvedEntities[0]?.references?.map(ref => ref.id)).toEqual(["masked"]);
    expect(masked.prompt).toContain("face-covering mask");
    expect(masked.prompt).toContain("Lean build");
    expect(resolve(baseScene).resolvedEntities.find(entity => entity.entityId === entityId1)?.references?.map(ref => ref.id)).toEqual(["base"]);
  });

  it("reuses the same mask while worn or held, and drops its reference when hidden or off-screen", () => {
    const now = new Date().toISOString();
    const profile: VisualEntityProfile = {
      id: "mask-profile", entityId: entityId2, visualType: "item", status: "approved",
      appearance: "Rigid red mask with a fastening strap", visualPrompt: "", negativePrompt: "", notes: "",
      variants: [], revision: 1, createdAt: now, updatedAt: now,
      references: [{ id: "mask-ref", role: "primary_reference", entityId: entityId2, imagePath: "mask.png", approved: true, source: "style_sheet", createdAt: now }],
    };
    bible.canonicalEntities[1] = { ...bible.canonicalEntities[1]!, type: "concept", canonicalName: "Jing Register", aliases: ["Opera Mask"] };
    const scenes: Scene[] = [
      { ...baseScene, visualChanges: { objects: [{ name: "Opera Mask", op: "add", set: { possessedBy: "Li Chen", wornBy: "Li Chen" } }] } },
      { ...baseScene, id: "scene-002", visualChanges: { characters: [{ name: "Li Chen", op: "update", set: { concealedItems: ["Opera Mask"] } }] } },
      { ...baseScene, id: "scene-003", visualChanges: {
        objects: [{ name: "Jing Register", op: "update", clearWornBy: true }],
        characters: [{ name: "Li Chen", op: "update", set: { visibleEquipment: ["Opera Mask"] } }],
      } },
      { ...baseScene, id: "scene-004" },
      { ...baseScene, id: "scene-005", visualChanges: {
        characters: [{ name: "Li Chen", op: "update", set: { visibleEquipment: ["Opera Mask"], concealedItems: ["Jing Register"] } }],
      } },
      { ...baseScene, id: "scene-006", characters: [], visualChanges: {
        characters: [{ name: "Li Chen", op: "update", set: { visibleEquipment: ["Opera Mask"] } }],
      } },
    ];
    const entities = bible.canonicalEntities.map(entity => canonicalEntitySchema.parse({ ...entity, firstAppearance: 1, lastKnownAppearance: 1 }));
    const continuity = resolveVisualContinuity({ scenes, entities });
    const resolve = (index: number) => resolveVisualCanonPrompt({
      scene: scenes[index]!, frameState: continuity.perScene[index]!.endState,
      story, bible, visualProfiles: { [entityId2]: profile }, artDirection,
    });
    const worn = resolve(0);
    expect(worn.resolvedEntities.find(entity => entity.entityId === entityId2)?.references?.map(ref => ref.id)).toEqual(["mask-ref"]);
    expect(worn.prompt).toContain("Li Chen wears Jing Register");
    expect(resolve(1).resolvedEntities.some(entity => entity.entityId === entityId2)).toBe(false);
    const held = resolve(2);
    expect(held.resolvedEntities.find(entity => entity.entityId === entityId2)?.references?.map(ref => ref.id)).toEqual(["mask-ref"]);
    expect(held.prompt).toContain("Jing Register is visible with Li Chen");
    expect(held.prompt).not.toContain("Li Chen wears Jing Register");
    expect(continuity.perScene[3]?.endState.objects).toEqual([{ name: "Jing Register", entityId: entityId2, possessedBy: "Li Chen", wornBy: null }]);
    expect(resolve(3).resolvedEntities.some(entity => entity.entityId === entityId2)).toBe(false);
    expect(resolve(3).prompt).toContain("REMOVED EQUIPMENT: Jing Register");
    expect(resolve(4).resolvedEntities.some(entity => entity.entityId === entityId2)).toBe(false);
    expect(resolve(5).resolvedEntities.some(entity => entity.entityId === entityId2)).toBe(false);
  });


  it("falls back to Story Bible description when visual profile is draft or missing", () => {
    // Neither entity has an approved visual profile
    const resolved = resolveVisualCanonPrompt({
      scene: baseScene,
      story,
      bible,
      artDirection,
      visualProfiles: {},
    });

    // Should contain base art direction
    expect(resolved.prompt).toContain("cinematic manhwa digital art");
    // Should contain scene summary & visualPrompt
    expect(resolved.prompt).toContain("Mount Hua Misty Pass");
    expect(resolved.prompt).toContain("Li Chen standing on the cliff edge");
    // Fallback: uses Story Bible description
    expect(resolved.prompt).toContain("Young swordsman from the Mount Hua sect with a ragged cloak");
    // Fingerprint for unapproved profiles should be empty
    expect(resolved.entityVisualFingerprints[entityId1]).toBeUndefined();
  });

  it("injects approved visual profile traits and produces deterministic entity fingerprints", () => {
    const profile: VisualEntityProfile = {
      id: "vp-1",
      entityId: entityId1,
      visualType: "character",
      status: "approved",
      revision: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      appearance: "Tall and lean, sharp jawline, messy raven hair tied with a red ribbon.",
      visualPrompt: "young swordsman, sharp jaw, raven hair with red ribbon, dark jade eyes, charcoal robe",
      notes: "",
      character: {
        hairColor: "raven",
        eyeColor: "dark jade",
        defaultOutfit: "Charcoal battle robe with reinforced leather vambraces",
        weapons: "Azure Dragon Halberd",
      },
      negativePrompt: "blonde hair, short hair, modern clothes",
      variants: [],
      references: [
        {
          id: "ref-1",
          entityId: entityId1,
          imagePath: "stories/demo/visual-profiles/ent_1/ref-1.png",
          role: "face_portrait",
          source: "uploaded",
          approved: true,
          createdAt: new Date().toISOString(),
        },
      ],
    };

    const resolved = resolveVisualCanonPrompt({
      scene: {
        ...baseScene,
        entityIds: [entityId1],
      },
      story,
      bible,
      artDirection,
      visualProfiles: { [entityId1]: profile },
    });

    // Layer 2: Approved entity appearance is injected
    expect(resolved.prompt).toContain("young swordsman, sharp jaw, raven hair with red ribbon");
    expect(resolved.prompt).toContain("Charcoal battle robe with reinforced leather vambraces");

    // Negative prompt contains profile additions
    expect(resolved.prompt).toContain("blonde hair, short hair, modern clothes");
    expect(resolved.negativePrompt).not.toContain("blonde hair, short hair, modern clothes");

    // Entity fingerprint is recorded
    expect(resolved.entityVisualFingerprints[entityId1]).toBeDefined();
    expect(typeof resolved.entityVisualFingerprints[entityId1]).toBe("string");

    // References list contains Li Chen
    const resolvedLiChen = resolved.resolvedEntities.find((r) => r.entityId === entityId1);
    expect(resolvedLiChen).toBeDefined();
    expect(resolvedLiChen?.references?.some((r) => r.id === "ref-1")).toBe(true);
  });

  it("injects Scene Direction parameters into the composed prompt", () => {
    const sceneWithDirection: Scene = {
      ...baseScene,
      direction: {
        shotType: "medium_wide",
        cameraAngle: "low_angle",
        composition: "dynamic",
        lighting: "golden sunset backlighting through pine trees",
        timeEnvironment: "sunset",
        characterExpressions: { "Li Chen": "fierce concentration, gritted teeth" },
        useCharacterReferences: true,
        useCreatureReferences: true,
        useLocationReferences: true,
        preserveWardrobeEquipment: true,
        useStoryArtDirection: true,
      },
    };

    const resolved = resolveVisualCanonPrompt({
      scene: sceneWithDirection,
      story,
      bible,
      artDirection,
      visualProfiles: {},
    });

    expect(resolved.prompt).toContain("medium wide");
    expect(resolved.prompt).toContain("low angle");
    expect(resolved.prompt).toContain("dynamic");
    expect(resolved.prompt).toContain("golden sunset backlighting through pine trees");
    expect(resolved.prompt).toContain("sunset");
    expect(resolved.prompt).toContain("fierce concentration, gritted teeth");
    expect(resolved.sceneDirectionFingerprint).toBeDefined();
  });

  it("injects Wardrobe and Visual Prompt overrides into Layer 5", () => {
    const sceneWithOverrides: Scene = {
      ...baseScene,
      overrides: {
        wardrobeOverrides: { "Li Chen": "torn battle robes, bloodstained bandages on left arm" },
        customVisualPrompt: "wind howling around the peak sending leaves swirling",
        customNegativePrompt: "sunny, bright smiles",
      },
    };

    const resolved = resolveVisualCanonPrompt({
      scene: sceneWithOverrides,
      story,
      bible,
      artDirection,
      visualProfiles: {},
    });

    expect(resolved.prompt).toContain("torn battle robes, bloodstained bandages on left arm");
    expect(resolved.prompt).toContain("wind howling around the peak sending leaves swirling");
    expect(resolved.negativePrompt).toContain("sunny, bright smiles");
  });

  it("keeps permanent identity while current continuity and scene overrides win over profile defaults", () => {
    const profile: VisualEntityProfile = {
      id: "vp-state", entityId: entityId1, visualType: "character", status: "approved", revision: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), appearance: "", visualPrompt: "", notes: "", negativePrompt: "", variants: [], references: [],
      character: {
        apparentAge: "nineteen", build: "lean", hairColor: "black", hairstyle: "long tied hair", eyeColor: "amber",
        distinguishingFeatures: "a crescent scar under his left eye",
        defaultOutfit: "black academy jacket and white shirt", shoes: "black boots", accessories: "silver pendant",
        weapons: "signature sword", equipment: "leather satchel",
      },
    };
    const resolved = resolveVisualCanonPrompt({
      scene: {
        ...baseScene,
        entityIds: [entityId1],
        visualPrompt: "Li Chen lies unconscious on the ground, shirtless and bleeding from a chest wound.",
        direction: { characterExpressions: { "Li Chen": "screaming in rage" } } as any,
        overrides: { wardrobeOverrides: { "Li Chen": "ceremonial white robe" }, customVisualPrompt: "His signature sword has been lost." },
      },
      story,
      bible,
      artDirection,
      visualProfiles: { [entityId1]: profile },
      visualContinuity: "Li Chen remains bloodied with torn-away clothing from the previous scene.",
    });

    expect(resolved.prompt).toContain("Age: nineteen");
    expect(resolved.prompt).toContain("Hair: black, long tied hair");
    expect(resolved.prompt).toContain("Owned weapons (not drawn or visible unless current action requires them): signature sword");
    expect(resolved.prompt).toContain("Scene override attire: ceremonial white robe");
    expect(resolved.prompt).toContain("shirtless and bleeding from a chest wound");
    expect(resolved.prompt).toContain("remains bloodied with torn-away clothing");
    expect(resolved.prompt).toContain("His signature sword has been lost");
    expect(resolved.prompt.match(/SCENE-STATE PRIORITY/g)).toHaveLength(1);
    expect(resolved.prompt).toContain("Do not infer a change from an omitted detail.");
    // Resolving a temporary state is read-only: the stored profile remains a default.
    expect(profile.character?.defaultOutfit).toBe("black academy jacket and white shirt");
  });

  it("keeps profile defaults available when the current scene does not contradict them", () => {
    const profile: VisualEntityProfile = {
      id: "vp-default", entityId: entityId1, visualType: "character", status: "approved", revision: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), appearance: "", visualPrompt: "", notes: "", negativePrompt: "", variants: [],
      references: [], character: { defaultOutfit: "black academy jacket and white shirt" },
    };
    const resolved = resolveVisualCanonPrompt({
      scene: { ...baseScene, entityIds: [entityId1], visualPrompt: "Li Chen walks into a room." },
      story, bible, artDirection, visualProfiles: { [entityId1]: profile },
    });
    expect(resolved.prompt).toContain("Default attire (overridable by current scene): black academy jacket and white shirt");
  });

  it("uses structured physical identity without mixed free-text defaults when wardrobe/equipment preservation is off", () => {
    const profile: VisualEntityProfile = {
      id: "vp-no-defaults", entityId: entityId1, visualType: "character", status: "approved", revision: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      appearance: "A young man with black hair in an academy jacket, carrying an ebony staff.",
      visualPrompt: "Young man, black hair, gray eyes, academy jacket, ebony staff",
      notes: "", negativePrompt: "", variants: [], references: [{
        id: "identity-ref", entityId: entityId1, role: "face_portrait", source: "uploaded", approved: true,
        imagePath: "stories/demo/visual-profiles/identity-ref.png", createdAt: new Date().toISOString(),
      }],
      character: {
        apparentAge: "young adult", gender: "man", height: "tall", build: "lean", skinTone: "warm tan",
        faceShape: "angular", hairColor: "black", hairstyle: "long and tied back", eyeColor: "gray",
        facialHair: "clean-shaven", distinguishingFeatures: "a small mole by the left eye",
        additionalAppearanceNotes: "A calm, youthful face.",
        defaultOutfit: "black academy jacket", shoes: "leather boots", accessories: "silver clasp",
        weapons: "ebony staff", equipment: "travel pack",
      },
    };
    const resolved = resolveVisualCanonPrompt({
      scene: { ...baseScene, entityIds: [entityId1], direction: { preserveWardrobeEquipment: false } as any },
      story, bible, artDirection, visualProfiles: { [entityId1]: profile },
    });

    expect(resolved.prompt).toContain("Gender: man");
    expect(resolved.prompt).toContain("Height: tall");
    expect(resolved.prompt).toContain("Skin tone: warm tan");
    expect(resolved.prompt).toContain("Face shape: angular");
    expect(resolved.prompt).toContain("Eyes: gray");
    expect(resolved.prompt).toContain("Facial hair: clean-shaven");
    expect(resolved.prompt).toContain("Persistent appearance notes: A calm, youthful face.");
    expect(resolved.prompt).not.toContain("academy jacket");
    expect(resolved.prompt).not.toContain("ebony staff");
    expect(resolved.prompt).not.toContain("leather boots");
    expect(resolved.prompt).not.toContain("silver clasp");
    expect(resolved.prompt).not.toContain("travel pack");
    // Disabling profile wardrobe defaults does not discard approved identity references.
    expect(resolved.resolvedEntities.find((entity) => entity.entityId === entityId1)?.references)
      .toEqual(profile.references);
    expect(resolved.resolvedEntities.find((entity) => entity.entityId === entityId1)?.weapons).toBeUndefined();
    expect(resolved.resolvedEntities.find((entity) => entity.entityId === entityId1)?.visualPrompt).toBeUndefined();
  });

  it("keeps explicit scene attire and current continuity when profile defaults are disabled", () => {
    const profile: VisualEntityProfile = {
      id: "vp-scene-override", entityId: entityId1, visualType: "character", status: "approved", revision: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), appearance: "", visualPrompt: "", notes: "", negativePrompt: "", variants: [], references: [],
      character: { hairColor: "black", defaultOutfit: "black academy jacket", weapons: "ebony staff" },
    };
    const resolved = resolveVisualCanonPrompt({
      scene: {
        ...baseScene, entityIds: [entityId1], direction: { preserveWardrobeEquipment: false } as any,
        overrides: { wardrobeOverrides: { [entityId1]: "ceremony robe" } },
      },
      story, bible, artDirection, visualProfiles: { [entityId1]: profile },
      visualContinuity: "A fresh bandage wraps his right forearm.",
    });

    expect(resolved.prompt).toContain("Scene override attire: ceremony robe");
    expect(resolved.prompt).toContain("A fresh bandage wraps his right forearm.");
    expect(resolved.prompt).not.toContain("black academy jacket");
    expect(resolved.prompt).not.toContain("ebony staff");
  });

  it("omits mixed legacy character text when sparse structured identity cannot separate its wardrobe/gear", () => {
    const profile: VisualEntityProfile = {
      id: "vp-legacy-sparse", entityId: entityId1, visualType: "character", status: "approved", revision: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), appearance: "A scarred veteran with a red coat and a long rifle.",
      visualPrompt: "", notes: "", negativePrompt: "", variants: [], references: [], character: {},
    };
    const resolved = resolveVisualCanonPrompt({
      scene: { ...baseScene, entityIds: [entityId1], direction: { preserveWardrobeEquipment: false } as any },
      story, bible, artDirection, visualProfiles: { [entityId1]: profile },
    });

    expect(resolved.prompt).not.toContain("LEGACY VISUAL PROFILE");
    expect(resolved.prompt).not.toContain("red coat");
    expect(resolved.prompt).not.toContain("long rifle");
  });

  it("uses identity-only legacy text as a fallback when structured character identity is sparse", () => {
    const profile: VisualEntityProfile = {
      id: "vp-legacy-identity", entityId: entityId1, visualType: "character", status: "approved", revision: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      appearance: "A scarred veteran with silver eyes and a weathered face.",
      visualPrompt: "", notes: "", negativePrompt: "", variants: [], references: [], character: {},
    };
    const resolved = resolveVisualCanonPrompt({
      scene: { ...baseScene, entityIds: [entityId1], direction: { preserveWardrobeEquipment: false } as any },
      story, bible, artDirection, visualProfiles: { [entityId1]: profile },
    });

    expect(resolved.prompt).toContain("LEGACY VISUAL PROFILE (sparse structured identity");
    expect(resolved.prompt).toContain("A scarred veteran with silver eyes and a weathered face.");
  });

  it("leaves non-character visual profile prompts unchanged when wardrobe defaults are disabled", () => {
    const itemProfile: VisualEntityProfile = {
      id: "vp-item", entityId: entityId2, visualType: "item", status: "approved", revision: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      appearance: "Ancient polearm with a carved dragon motif.",
      visualPrompt: "Ancient polearm, celestial steel, glowing runes", notes: "", negativePrompt: "", variants: [], references: [],
      item: { shape: "long polearm", materials: "celestial steel", magicalEffects: "glowing runes" },
    };
    const resolved = resolveVisualCanonPrompt({
      scene: {
        ...baseScene, characters: [], entityIds: [entityId2],
        direction: { preserveWardrobeEquipment: false } as any,
      },
      story, bible, artDirection, visualProfiles: { [entityId2]: itemProfile },
    });

    expect(resolved.prompt).toContain("Ancient polearm, celestial steel, glowing runes");
    expect(resolved.prompt).toContain("Shape: long polearm");
    expect(resolved.prompt).toContain("Materials: celestial steel");
  });

  it("honors scene Visual Canon toggles without removing Story Bible fallback", () => {
    const profile: VisualEntityProfile = {
      id: "vp-toggle", entityId: entityId1, visualType: "character", status: "approved", revision: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), appearance: "profile appearance", visualPrompt: "profile identity", notes: "", negativePrompt: "profile-negative", variants: [], references: [],
      character: { defaultOutfit: "academy uniform", weapons: "signature sword" },
    };
    const resolved = resolveVisualCanonPrompt({
      scene: { ...baseScene, entityIds: [entityId1], direction: { useCharacterReferences: false, preserveWardrobeEquipment: false, useStoryArtDirection: false } as any },
      story, bible, artDirection, visualProfiles: { [entityId1]: profile },
    });
    expect(resolved.prompt).toContain("Young swordsman from the Mount Hua sect");
    expect(resolved.prompt).not.toContain("profile identity");
    expect(resolved.prompt).not.toContain("academy uniform");
    expect(resolved.prompt).not.toContain("STORY ART DIRECTION:");
    expect(resolved.negativePrompt).not.toContain("profile-negative");
  });

  it("detects fine-grained fingerprint staleness accurately", () => {
    const profile: VisualEntityProfile = {
      id: "vp-1",
      entityId: entityId1,
      visualType: "character",
      status: "approved",
      revision: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      appearance: "",
      visualPrompt: "young swordsman",
      negativePrompt: "",
      notes: "",
      variants: [],
      references: [],
    };

    const res1 = resolveVisualCanonPrompt({
      scene: baseScene,
      story,
      bible,
      artDirection,
      visualProfiles: { [entityId1]: profile },
    });

    // Modifying only the scene direction changes sceneDirectionFingerprint and promptFingerprint,
    // but keeps artDirectionFingerprint and entityVisualFingerprints identical
    const scene2: Scene = {
      ...baseScene,
      direction: { shotType: "close_up" } as any,
    };
    const res2 = resolveVisualCanonPrompt({
      scene: scene2,
      story,
      bible,
      artDirection,
      visualProfiles: { [entityId1]: profile },
    });

    expect(res2.artDirectionFingerprint).toBe(res1.artDirectionFingerprint);
    expect(res2.entityVisualFingerprints).toEqual(res1.entityVisualFingerprints);
    expect(res2.sceneDirectionFingerprint).not.toBe(res1.sceneDirectionFingerprint);
    expect(res2.resolvedPromptFingerprint).not.toBe(res1.resolvedPromptFingerprint);
  });

  describe("mature artwork styling and figure traits", () => {
    const femaleProfile = (figure?: "smaller" | "normal" | "larger", gender = "female"): VisualEntityProfile => ({
      id: "vp-figure", entityId: entityId1, visualType: "character", status: "approved", revision: 1,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), appearance: "", visualPrompt: "", notes: "", negativePrompt: "", variants: [], references: [],
      character: { gender, build: "lean", ...(figure ? { figure } : {}) },
    });
    const matureStory = { ...story, artwork: { ...story.artwork, adultContent: true } };
    const resolve = (profile: VisualEntityProfile, targetStory = story) => resolveVisualCanonPrompt({
      scene: { ...baseScene, entityIds: [entityId1] },
      story: targetStory,
      bible,
      artDirection,
      visualProfiles: { [entityId1]: profile },
    });

    it("adds the mature styling block only when adultContent is enabled", () => {
      expect(resolve(femaleProfile("normal")).prompt).not.toContain("MATURE CHARACTER STYLING");
      expect(resolve(femaleProfile("normal"), matureStory).prompt).toContain("MATURE CHARACTER STYLING");
    });

    it("serializes figure traits for female characters only when adultContent is enabled", () => {
      expect(resolve(femaleProfile("larger"), matureStory).prompt).toContain("Figure: exaggerated very curvaceous with an especially full bust, hips, and big round butt that pokes out from a side angle view. Breast size should be a minimum of a DD cup or E cup.");
      expect(resolve(femaleProfile("normal"), matureStory).prompt).toContain("Figure: curvaceous with a full bust, hips, and rounded butt that pokes out from a side angle view. Breast size should be a minimum of a D cup.");
      expect(resolve(femaleProfile("smaller"), matureStory).prompt).not.toContain("Figure:");
      expect(resolve(femaleProfile(), matureStory).prompt).toContain("Figure: curvaceous with a full bust");
      expect(resolve(femaleProfile("larger")).prompt).not.toContain("Figure:");
    });

    it("never serializes figure traits for non-female characters", () => {
      expect(resolve(femaleProfile("larger", "male"), matureStory).prompt).not.toContain("Figure:");
      expect(resolve(femaleProfile("larger", ""), matureStory).prompt).not.toContain("Figure:");
    });
  });
  it("selects references from the resolved manual frame rather than reactivating planner deltas", () => {
    const scene={...baseScene,visualChanges:{characters:[{name:"Li Chen",op:"update" as const,set:{activeAbilities:["Blood vision"],wardrobe:"battle armor",visibleEquipment:["sword"]}}]}};
    const resolved=resolveVisualCanonPrompt({scene,story,bible,artDirection:artDirection!,visualProfiles:{},frameState:{characters:[{name:"Li Chen",wardrobe:"plain robe",activeAbilities:[],visibleEquipment:[]}],environment:{description:"Kitchen"},objects:[]}});
    expect(resolved.referenceContextByEntity?.[entityId1]).toMatchObject({wardrobe:"plain robe",activeAbilities:[],visibleEquipment:[],activeState:false,location:"Kitchen"});
    expect(resolved.referenceContext?.location).toBe("Kitchen");
  });

});
