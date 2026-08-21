const SEARCH_URL = "https://api.mapbox.com/search/searchbox/v1/forward";
const KING_COUNTY_BBOX = "-122.55,47.08,-121.05,47.79";
const CONTEXT_WORDS = new Set([
  "seattle", "washington", "king", "county", "wa", "usa", "us",
  "the", "at", "near", "on", "in", "from", "to",
]);

function words(value) {
  return [...new Set(String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/)
    .filter((word) => word.length > 1 && !CONTEXT_WORDS.has(word)))];
}

function relevantToQuery(query, place) {
  const queryWords = words(query);
  const resultWords = new Set(words(`${place.name} ${place.address || ""}`));
  if (queryWords.length === 0) return true;
  if (!resultWords.has(queryWords[0])) return false;
  const matches = queryWords.filter((word) => resultWords.has(word)).length;
  return matches >= Math.min(2, Math.ceil(queryWords.length * 0.5));
}

export async function searchMapbox(query, accessToken, limit = 3) {
  if (!accessToken || accessToken.includes("placeholder_replace")) {
    throw new Error("Mapbox location search is not configured.");
  }
  const url = new URL(SEARCH_URL);
  url.searchParams.set("q", query);
  url.searchParams.set("access_token", accessToken);
  url.searchParams.set("language", "en");
  url.searchParams.set("country", "US");
  url.searchParams.set("proximity", "-122.3321,47.6062");
  url.searchParams.set("bbox", KING_COUNTY_BBOX);
  url.searchParams.set("types", "poi,address,street,neighborhood,place,locality");
  url.searchParams.set("limit", String(Math.min(5, Math.max(1, limit))));
  const response = await fetch(url, {
    headers: { Accept: "application/geo+json, application/json" },
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error("Mapbox rejected the configured access token.");
    }
    throw new Error(`Mapbox location search returned HTTP ${response.status}.`);
  }
  const length = Number(response.headers.get("content-length") || 0);
  if (length > 1_000_000) throw new Error("Mapbox response exceeded the size limit.");
  const data = await response.json();
  return (data.features || []).map((feature) => {
    const properties = feature.properties || {};
    const [longitude, latitude] = feature.geometry?.coordinates || [];
    return {
      name: properties.name_preferred || properties.name || query,
      address: properties.full_address || properties.place_formatted || properties.address || null,
      featureType: properties.feature_type || null,
      latitude: Number(latitude),
      longitude: Number(longitude),
      categories: properties.poi_category || [],
    };
  }).filter((place) => Number.isFinite(place.latitude) && Number.isFinite(place.longitude))
    .filter((place) => relevantToQuery(query, place));
}
