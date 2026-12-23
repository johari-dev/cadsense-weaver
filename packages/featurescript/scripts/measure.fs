function(context is Context, queries)
{
    const at = function(p) { return [p[0] / meter, p[1] / meter, p[2] / meter]; };
    var bodies = [];
    for (var b in evaluateQuery(context, qEverything(EntityType.BODY)))
    {
        var r = { "id" : transientQueriesToStrings(b), "type" : "OTHER" };
        for (var t in [["SOLID", BodyType.SOLID], ["SHEET", BodyType.SHEET], ["WIRE", BodyType.WIRE], ["POINT", BodyType.POINT], ["MATE_CONNECTOR", BodyType.MATE_CONNECTOR]])
        {
            if (evaluateQuery(context, qBodyType(b, t[1])) != [])
                r["type"] = t[0];
        }
        r["sketch"] = evaluateQuery(context, qSketchFilter(b, SketchObject.YES)) != [];
        r["construction"] = evaluateQuery(context, qConstructionFilter(b, ConstructionObject.YES)) != [];
        if (r["type"] == "SOLID")
            try silent { r["volume"] = evVolume(context, { "entities" : b, "accuracy" : VolumeAccuracy.HIGH }) / meter ^ 3; }
        try silent
        {
            const bounds = evBox3d(context, { "topology" : b, "tight" : true });
            r["box"] = concatenateArrays([at(bounds.minCorner), at(bounds.maxCorner)]);
        }
        // [id, area, surface type, center x, y, z]
        r["faces"] = [];
        for (var f in evaluateQuery(context, qOwnedByBody(b, EntityType.FACE)))
        {
            var o = [transientQueriesToStrings(f), -1, "?"];
            try silent { o[1] = evArea(context, { "entities" : f }) / meter ^ 2; }
            try silent { const s = evSurfaceDefinition(context, { "face" : f }); o[2] = s is Plane ? "PLANE" : toString(s.surfaceType); }
            try silent { o = concatenateArrays([o, at(evApproximateCentroid(context, { "entities" : f }))]); }
            r["faces"] = append(r["faces"], o);
        }
        // [id, length, middle x, y, z]
        r["edges"] = [];
        for (var e in evaluateQuery(context, qOwnedByBody(b, EntityType.EDGE)))
        {
            var o = [transientQueriesToStrings(e), -1];
            try silent { o[1] = evLength(context, { "entities" : e }) / meter; }
            try silent { o = concatenateArrays([o, at(evEdgeTangentLine(context, { "edge" : e, "parameter" : 0.5 }).origin)]); }
            r["edges"] = append(r["edges"], o);
        }
        // [id, x, y, z]
        r["vertices"] = [];
        for (var v in evaluateQuery(context, qOwnedByBody(b, EntityType.VERTEX)))
        {
            var o = [transientQueriesToStrings(v)];
            try silent { o = concatenateArrays([o, at(evVertexPoint(context, { "vertex" : v }))]); }
            r["vertices"] = append(r["vertices"], o);
        }
        bodies = append(bodies, r);
    }
    return bodies;
}
