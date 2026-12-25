"""Makes sure the admin database knows the country (server#124).

Usage: admins.py <admins.sqlite>, written by valhalla_build_admins.

A regional extract (Kansai) holds the prefectures' borders but only a part of
Japan's, so Valhalla skips the country. It then takes every road as driven on
the right and applies no country rules. For Japanese prefectures without their
country, this adds Japan: the prefectures' area and 0.5 degrees around it (for
roads that the extract has just across its edge). The values are the ones
Valhalla sets itself for an extract of all of Japan. An extract of a whole
country is left as it is.
"""

import re
import sqlite3
import sys

db = sqlite3.connect(sys.argv[1])
db.enable_load_extension(True)
db.execute("select load_extension('mod_spatialite')")

countries = db.execute("select name, drive_on_right from admins where admin_level = 2").fetchall()
if countries:
    for name, right in countries:
        print(f"country in the extract: {name}, drives on the {'right' if right else 'left'}")
    sys.exit()

regions = db.execute("select name, iso_code from admins where admin_level = 4").fetchall()
if not regions or not all(
    re.search("[都道府県]$", name) and re.fullmatch(r"\d\d", iso or "") for name, iso in regions
):
    sys.exit("error: no country in the extract, and it is not a part of Japan: use a whole country's extract")

with db:
    japan = db.execute(
        """
        insert into admins (admin_level, iso_code, name, name_en, drive_on_right,
                            allow_intersection_names, default_language, supported_languages, geom)
        select 2, 'JP', '日本', 'Japan', 0, 1, 'ja', 'ja;en',
               CastToMulti(ST_Union(ST_Buffer(ST_SimplifyPreserveTopology(geom, 0.01), 0.5)))
        from admins where admin_level = 4
        """
    ).lastrowid
    db.execute(
        "update admins set parent_admin = ?, drive_on_right = 0, allow_intersection_names = 1 where admin_level = 4",
        (japan,),
    )
    (valid,) = db.execute("select ST_IsValid(geom) from admins where rowid = ?", (japan,)).fetchone()
    if valid != 1:
        sys.exit("error: could not add Japan to the admin data")
print("added Japan (drives on the left) around " + ", ".join(name for name, _ in regions))
