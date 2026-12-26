"""Generate the data of the iPhone app from the backend code.

Writes the two ranked word lists and the test fixtures. The script imports
app.py and must run in the desutom-backend container, so that the ranking uses
the same Python and library versions as the web version. See ../README.md.
"""
import json
import os
import random
import sys
from collections import Counter

BACKEND_DIR = '/app'
IOS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RESOURCES_DIR = os.path.join(IOS_DIR, 'Desutom', 'Resources')
FIXTURES_PATH = os.path.join(IOS_DIR, 'DesutomTests', 'fixtures.json')

RED, YELLOW, BLUE = 'red', '#DAA520', 'blue'
RANDOM_GAMES = 200

# app.py loads the lexicon from the working directory on import
os.chdir(BACKEND_DIR)
sys.path.insert(0, BACKEND_DIR)
import app  # noqa: E402

client = app.app.test_client()


def query(stack, canonical):
    response = client.post('/desutom/api/words',
                           json={'stackedWords': stack, 'canonical': canonical})
    if response.status_code != 200:
        raise RuntimeError('Backend error for %r' % stack)
    return response.get_json()


def ranked_words(canonical):
    # Any request loads the reference words of the mode into the backend globals
    query([{'word': 'A', 'colors': [RED]}], canonical)
    words = app.rank_words_by_entropy(app.refwords, app.dictionary_frequencies)
    return app.unique_first_occurrences(words)


def feedback(guess, target):
    """Colors of a guess, as given by the game."""
    colors = [BLUE] * len(guess)
    remaining = Counter()
    for i, (played, expected) in enumerate(zip(guess, target)):
        if played == expected:
            colors[i] = RED
        else:
            remaining[expected] += 1
    for i, played in enumerate(guess):
        if colors[i] != RED and remaining[played] > 0:
            colors[i] = YELLOW
            remaining[played] -= 1
    return colors


def stacked(word, colors):
    return {'word': word.upper(), 'colors': colors}


def fixed_games():
    """Cases which random games are unlikely to cover."""
    stacks = [
        [stacked('A', [RED])],
        [stacked('ZZZZZ', [RED] * 5)],
        [stacked('ABCDE', [BLUE] * 5)],
        [stacked('EPEE', [YELLOW, BLUE, RED, BLUE])],
        [stacked('ELEVE', [RED, BLUE, YELLOW, BLUE, BLUE])],
        [stacked('ARBRE', feedback('arbre', 'ombre')),
         stacked('ARBRES', feedback('arbres', 'ombres'))],
    ]
    return [(stack, canonical) for stack in stacks for canonical in (True, False)]


def random_games(words_by_mode, count, seed=0):
    rng = random.Random(seed)
    games = []
    for index in range(count):
        canonical = index % 2 == 0
        words = [w for w in words_by_mode[canonical] if w.isalpha()]
        target = rng.choice([w for w in words if 4 <= len(w) <= 12])
        same_length = [w for w in words if len(w) == len(target)]
        same_first = [w for w in same_length if w[0] == target[0]]
        stack = []
        for _ in range(rng.randint(1, 4)):
            guess = rng.choice(same_first if rng.random() < 0.7 else same_length)
            colors = feedback(guess, target)
            if rng.random() < 0.2:  # colors wrongly entered
                colors = [rng.choice((RED, YELLOW, BLUE)) for _ in guess]
            stack.append(stacked(guess, colors))
        games.append((stack, canonical))
    return games


def main():
    words_by_mode = {canonical: ranked_words(canonical) for canonical in (True, False)}

    os.makedirs(RESOURCES_DIR, exist_ok=True)
    for canonical, name in ((True, 'words-lemmas.txt'), (False, 'words-all.txt')):
        with open(os.path.join(RESOURCES_DIR, name), 'w', encoding='utf-8') as f:
            f.write('\n'.join(words_by_mode[canonical]) + '\n')
        print('%s: %d words' % (name, len(words_by_mode[canonical])))

    fixtures = [
        {'canonical': canonical, 'stack': stack, 'expected': query(stack, canonical)}
        for stack, canonical in fixed_games() + random_games(words_by_mode, RANDOM_GAMES)
    ]
    os.makedirs(os.path.dirname(FIXTURES_PATH), exist_ok=True)
    with open(FIXTURES_PATH, 'w', encoding='utf-8') as f:
        # One game per line, to keep differences readable
        f.write('[\n' + ',\n'.join(
            json.dumps(game, separators=(',', ':')) for game in fixtures) + '\n]\n')
    print('fixtures.json: %d games, %d with results' %
          (len(fixtures), sum(bool(game['expected']) for game in fixtures)))


if __name__ == '__main__':
    main()
