import math

EARTH_RADIUS_M = 6_371_000.0


def parse_float(val):
    if val is None or isinstance(val, bool):
        return None
    s = str(val).strip()
    if not s:
        return None
    try:
        num = float(s)
    except ValueError:
        return None
    if not math.isfinite(num):
        return None
    return num


def parse_coords(lat, lng):
    """Return (lat, lng) floats if valid WGS-84 coordinates, else None."""
    lat_f = parse_float(lat)
    lng_f = parse_float(lng)
    if lat_f is None or lng_f is None:
        return None
    if not (-90.0 <= lat_f <= 90.0 and -180.0 <= lng_f <= 180.0):
        return None
    # Reject Null Island (0, 0) unless genuinely intentional — standard guard against unset defaults
    if lat_f == 0.0 and lng_f == 0.0:
        return None
    return (lat_f, lng_f)


def haversine_meters(lat1, lng1, lat2, lng2):
    """Great-circle distance between two lat/lng points in meters."""
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    d_phi = math.radians(lat2 - lat1)
    d_lam = math.radians(lng2 - lng1)
    a = (
        math.sin(d_phi / 2.0) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(d_lam / 2.0) ** 2
    )
    c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))
    return round(EARTH_RADIUS_M * c, 1)


def format_distance(meters):
    if meters is None:
        return ""
    if meters >= 1000:
        return f"{meters / 1000:.2f} km"
    return f"{int(round(meters))} m"


def get_gps_config(settings):
    """Extract normalized GPS Guard & delivery radius settings."""
    rest_coords = parse_coords(settings.get("restaurant_lat"), settings.get("restaurant_lng"))
    guard_enabled = settings.get("gps_guard_enabled", "0") == "1"
    require_dine_in = settings.get("gps_guard_require_dine_in", "1") == "1"
    require_delivery = settings.get("gps_guard_require_delivery", "1") == "1"

    radius_m = parse_float(settings.get("gps_radius_m"))
    radius_m = 150.0 if radius_m is None else max(25.0, min(2000.0, radius_m))

    max_accuracy_m = parse_float(settings.get("gps_max_accuracy_m"))
    max_accuracy_m = 200.0 if max_accuracy_m is None else max(20.0, min(5000.0, max_accuracy_m))

    delivery_max_km = parse_float(settings.get("delivery_max_km"))
    delivery_max_km = 5.0 if delivery_max_km is None else max(0.5, min(50.0, delivery_max_km))

    return {
        "enabled": guard_enabled,
        "configured": rest_coords is not None,
        "restaurant_lat": rest_coords[0] if rest_coords else None,
        "restaurant_lng": rest_coords[1] if rest_coords else None,
        "require_dine_in": require_dine_in,
        "require_delivery": require_delivery,
        "radius_m": radius_m,
        "max_accuracy_m": max_accuracy_m,
        "delivery_max_km": delivery_max_km,
        "delivery_max_m": delivery_max_km * 1000.0,
    }


def evaluate_gps_guard(order_type, lat, lng, accuracy, settings):
    """
    Evaluate GPS Guard for an order ('dine_in' or 'delivery').

    Returns dict:
        required (bool): whether GPS check must pass for this order_type
        configured (bool): whether restaurant coordinates are set
        verified (bool): whether supplied coordinates are inside allowed radius & accuracy
        allowed (bool): whether the order should be permitted
        distance_m (float|None)
        max_distance_m (float)
        accuracy_m (float|None)
        lat (float|None), lng (float|None)
        status_code (int): HTTP code if disallowed
        reason (str): human-readable explanation
    """
    cfg = get_gps_config(settings)
    is_delivery = order_type == "delivery"
    required = cfg["enabled"] and cfg["configured"] and (
        cfg["require_delivery"] if is_delivery else cfg["require_dine_in"]
    )
    max_distance_m = cfg["delivery_max_m"] if is_delivery else cfg["radius_m"]

    coords = parse_coords(lat, lng)
    acc = parse_float(accuracy)
    if acc is not None and acc < 0:
        acc = None

    distance_m = None
    if coords is not None and cfg["configured"]:
        distance_m = haversine_meters(
            coords[0], coords[1], cfg["restaurant_lat"], cfg["restaurant_lng"]
        )

    # Not required (either guard off, this mode exempt, or restaurant coords not set yet)
    if not required:
        verified = False
        reason = "GPS Guard is not enforced for this order."
        if coords is not None and cfg["configured"] and distance_m is not None:
            within = distance_m <= max_distance_m
            acc_ok = acc is None or acc <= cfg["max_accuracy_m"]
            verified = within and acc_ok
            if verified:
                reason = f"Location verified ({format_distance(distance_m)} from restaurant)."
            elif not acc_ok:
                reason = f"GPS accuracy is low (±{int(round(acc))} m)."
            else:
                reason = f"Outside {'delivery' if is_delivery else 'dine-in'} range ({format_distance(distance_m)} away, max {format_distance(max_distance_m)})."
        elif cfg["enabled"] and not cfg["configured"]:
            reason = "GPS Guard is enabled, but restaurant coordinates are not set in Settings."
        return {
            "required": False,
            "configured": cfg["configured"],
            "verified": verified,
            "allowed": True,
            "distance_m": distance_m,
            "max_distance_m": max_distance_m,
            "accuracy_m": acc,
            "lat": coords[0] if coords else None,
            "lng": coords[1] if coords else None,
            "status_code": 200,
            "reason": reason,
        }

    # Guard IS strictly required
    if coords is None:
        msg = (
            "Please share your delivery GPS pin to verify you are within our delivery zone."
            if is_delivery
            else "GPS Guard is active. Please allow location access to verify you are at the restaurant."
        )
        return {
            "required": True,
            "configured": True,
            "verified": False,
            "allowed": False,
            "distance_m": None,
            "max_distance_m": max_distance_m,
            "accuracy_m": acc,
            "lat": None,
            "lng": None,
            "status_code": 400,
            "reason": msg,
        }

    if acc is not None and acc > cfg["max_accuracy_m"]:
        return {
            "required": True,
            "configured": True,
            "verified": False,
            "allowed": False,
            "distance_m": distance_m,
            "max_distance_m": max_distance_m,
            "accuracy_m": acc,
            "lat": coords[0],
            "lng": coords[1],
            "status_code": 400,
            "reason": (
                f"GPS accuracy is too low (±{int(round(acc))} m, max ±{int(round(cfg['max_accuracy_m']))} m). "
                "Please enable high-accuracy location / move near a window and retry."
            ),
        }

    if distance_m > max_distance_m:
        if is_delivery:
            msg = (
                f"Sorry, your location is {format_distance(distance_m)} away — "
                f"outside our {format_distance(max_distance_m)} delivery range."
            )
        else:
            msg = (
                f"GPS Guard blocked this dine-in order: you appear to be {format_distance(distance_m)} away "
                f"(allowed radius: {format_distance(max_distance_m)}). Please order from inside the restaurant or switch to Delivery."
            )
        return {
            "required": True,
            "configured": True,
            "verified": False,
            "allowed": False,
            "distance_m": distance_m,
            "max_distance_m": max_distance_m,
            "accuracy_m": acc,
            "lat": coords[0],
            "lng": coords[1],
            "status_code": 403,
            "reason": msg,
        }

    return {
        "required": True,
        "configured": True,
        "verified": True,
        "allowed": True,
        "distance_m": distance_m,
        "max_distance_m": max_distance_m,
        "accuracy_m": acc,
        "lat": coords[0],
        "lng": coords[1],
        "status_code": 200,
        "reason": f"GPS verified ({format_distance(distance_m)} from restaurant).",
    }
