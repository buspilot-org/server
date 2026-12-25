"""Checks finished tiles before the service gets them (server#124).

Usage: check.py <valhalla.json> <lon,lat> <lon,lat>

There must be a route between the two places, its roads must be in a known
country, and in Japan they must be driven on the left.
"""

import json
import subprocess
import sys

# Without node.admin_index the answer has no countries.
ATTRIBUTES = ["edge.drive_on_right", "node.admin_index", "admin.country_code"]

config, *places = sys.argv[1:]


def ask(action, request):
    done = subprocess.run(
        ["valhalla_service", config, action, json.dumps(request)], capture_output=True, text=True
    )
    if done.returncode != 0:
        sys.exit(f"error: {action} failed: {(done.stdout + done.stderr).strip()[-500:]}")
    return json.loads(done.stdout)


locations = [dict(zip(("lon", "lat"), map(float, place.split(",")))) for place in places]

trip = ask("route", {"locations": locations, "costing": "auto"})["trip"]
if trip["summary"]["length"] < 1:
    sys.exit("error: the two places of the check are on the same road, or too close")

# The same line again, for what the tiles say about its roads.
road = ask(
    "trace_attributes",
    {
        "encoded_polyline": trip["legs"][0]["shape"],
        "costing": "auto",
        "shape_match": "walk_or_snap",
        "filters": {"action": "include", "attributes": ATTRIBUTES},
    },
)
countries = {admin.get("country_code") for admin in road.get("admins", [])}
right = sum(edge["drive_on_right"] for edge in road["edges"])
if not countries or not all(countries):
    sys.exit("error: roads without a country: the admin data is missing in the tiles")
if "JP" in countries and right:
    sys.exit(f"error: {right} of {len(road['edges'])} roads in Japan are driven on the right")

print(
    f"check route: {trip['summary']['length']:.1f} km, {trip['summary']['time'] / 60:.0f} min, "
    f"{len(road['edges'])} roads in {', '.join(sorted(countries))}, {right} driven on the right"
)
